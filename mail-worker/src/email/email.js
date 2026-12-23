import PostalMime from 'postal-mime';
import emailService from '../service/email-service';
import accountService from '../service/account-service';
import settingService from '../service/setting-service';
import attService from '../service/att-service';
import constant from '../const/constant';
import fileUtils from '../utils/file-utils';
import { emailConst, isDel, settingConst } from '../const/entity-const';
import emailUtils from '../utils/email-utils';
import roleService from '../service/role-service';
import userService from '../service/user-service';
import telegramService from '../service/telegram-service';
import aiService from '../service/ai-service';
import { sendSecurityNotice } from '../service/security-notice.mjs';
import appleAutoService from '../service/appleauto-service';

export async function email(message, env, ctx) {

	try {

		const {
			receive,
			tgChatId,
			tgBotStatus,
			forwardStatus,
			forwardEmail,
			ruleEmail,
			ruleType,
			r2Domain,
			noRecipient,
			blackSubject,
			blackContent,
			blackFrom,
			aiCode,
			aiCodeFilter,
			resendTokens
		} = await settingService.query({ env });

		if (receive === settingConst.receive.CLOSE) {
			message.setReject('Service suspended');
			return;
		}

		// Decode the stream as a whole. A UTF-8 character may span multiple chunks.
		const content = await new Response(message.raw).text();
		const email = await PostalMime.parse(content);

		const blockFlag = checkBlock(blackSubject, blackContent, blackFrom, email);

		if (blockFlag) {
			message.setReject('Message rejected');
			return;
		}

		const account = await accountService.selectByEmailIncludeDel({ env: env }, message.to);

		if (!account && noRecipient === settingConst.noRecipient.CLOSE) {
			message.setReject('Recipient not found');
			return;
		}

		let userRow = {};

		if (account) {
			userRow = await userService.selectByIdIncludeDel({ env: env }, account.userId);
		}

		if (account && userRow.email !== env.admin) {

			let { banEmail, availDomain } = await roleService.selectByUserId({ env: env }, account.userId);

			if (!roleService.hasAvailDomainPerm(availDomain, message.to)) {
				message.setReject('The recipient is not authorized to use this domain.');
				return;
			}

			if (roleService.isBanEmail(banEmail, email.from.address)) {
				message.setReject('The recipient is disabled from receiving emails.');
				return;
			}

		}

		if (!email.to) {
			email.to = [{ address: message.to, name: emailUtils.getName(message.to) }];
		}

		const toName = email.to.find(item => item.address === message.to)?.name || '';
		const code = await aiService.extractCode({ env }, email, { aiCode, aiCodeFilter });

		const params = {
			toEmail: message.to,
			toName: toName,
			sendEmail: email.from.address,
			name: email.from.name || emailUtils.getName(email.from.address),
			subject: email.subject,
			code,
			content: email.html,
			text: email.text,
			cc: email.cc ? JSON.stringify(email.cc) : '[]',
			bcc: email.bcc ? JSON.stringify(email.bcc) : '[]',
			recipient: JSON.stringify(email.to),
			inReplyTo: email.inReplyTo,
			relation: email.references,
			messageId: email.messageId,
			userId: account ? account.userId : 0,
			accountId: account ? account.accountId : 0,
			isDel: isDel.DELETE,
			status: emailConst.status.SAVING
		};

		const attachments = [];
		const cidAttachments = [];

		for (let item of email.attachments) {
			let attachment = { ...item };
			attachment.key = constant.ATTACHMENT_PREFIX + await fileUtils.getBuffHash(attachment.content) + fileUtils.getExtFileName(item.filename);
			attachment.size = item.content.length ?? item.content.byteLength;
			attachments.push(attachment);

			if (attachment.contentId) {
				cidAttachments.push(attachment);
			}
		}

		let emailRow = await emailService.receive({ env }, params, cidAttachments, r2Domain);

		attachments.forEach(attachment => {
			attachment.emailId = emailRow.emailId;
			attachment.userId = emailRow.userId;
			attachment.accountId = emailRow.accountId;
		});

		try {
			if (attachments.length > 0) {
				await attService.addAtt({ env }, attachments);
			}
		} catch (e) {
			console.error(e);
		}

		emailRow = await emailService.completeReceive(
			{ env },
			account ? emailConst.status.RECEIVE : emailConst.status.NOONE,
			emailRow.emailId
		);

		if (!emailRow) throw new Error('Mail storage finalization returned no row');
		console.info(account ? '[Cloud-Mail] delivery=stored mailbox=inbox' : '[Cloud-Mail] delivery=stored mailbox=unassigned');

		// Fixed-content owner notices are independent of existing forwarding rules.
		const notice = sendSecurityNotice({
			env, sender: email.from?.address, recipient: message.to, subject: email.subject,
			ownerMailbox: !account || Boolean(userRow.email && userRow.email === env.admin),
			send: async ({ from, to, subject, text }) => {
				const params = { name: 'Cloud Mail Notice', accountEmail: from,
					receiveEmail: [to], subject, text, attachments: [] };
				let result;
				if (env.email) {
					result = await emailService.sendByCloudflareEmail({ env }, params);
				} else {
					const token = resendTokens?.[from.split('@').pop().toLowerCase()];
					if (!token) throw new Error('Notification sender unavailable');
					result = await emailService.sendByResend(token, params);
				}
				if (!result?.data?.id || result.error) throw new Error('Notification was not accepted');
			}
		});
		if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(notice);
		else await notice;

		if (ruleType === settingConst.ruleType.RULE) {

			const emails = ruleEmail.split(',');

			if (!emails.includes(message.to)) {
				return;
			}

		}

		// 推送 Apple 邮件到 AppleAutoPro 邮件解锁链接
		const appleAutoRelayPromise = appleAutoService.relay({
			env,
			message,
			parsedEmail: email,
			raw: content
		});

		if (ctx && typeof ctx.waitUntil === 'function') {
			ctx.waitUntil(appleAutoRelayPromise);
		} else {
			await appleAutoRelayPromise;
		}

		// 转发到 TG
		if (tgBotStatus === settingConst.tgBotStatus.OPEN && tgChatId) {
			await telegramService.sendEmailToBot({ env }, emailRow);
		}

		// 转发到其他邮箱
		if (forwardStatus === settingConst.forwardStatus.OPEN && forwardEmail) {

			const emails = forwardEmail.split(',');

			await Promise.all(emails.map(async email => {

				try {
					await message.forward(email);
				} catch (e) {
					console.error(`转发邮箱 ${email} 失败：`, e);
				}

			}));

		}

	} catch (e) {
		console.error('邮件接收异常: ', e);
		throw e;
	}
}

function checkBlock(blackSubjectStr, blackContentStr, blackFromStr, email) {

	const blackFromList = blackFromStr ? blackFromStr.split(',') : [];
	const blackContentList = blackContentStr ? blackContentStr.split(',') : [];
	const blackSubjectList = blackSubjectStr ? blackSubjectStr.split(',') : [];

	for (const blackSubject of blackSubjectList) {
		if (email.subject?.includes(blackSubject)) {
			return true;
		}
	}

	for (const blackContent of blackContentList) {
		if (email.html?.includes(blackContent) || email.text?.includes(blackContent)) {
			return true;
		}
	}

	for (const blackFrom of blackFromList) {
		if (email.from.address === blackFrom || emailUtils.getDomain(email.from.address) === blackFrom) {
			return true;
		}
	}

	return false;

}
