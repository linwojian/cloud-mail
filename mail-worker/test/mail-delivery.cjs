// Offline tests. Use the Worker mail handler, project MIME parser, constants
// and AI service. Replace the database and every network dependency.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const body = '通知正文，跨分块的中文与表情 📬';
const recipient = 'inbox@example.invalid';
const raw = [
	'From: Sender <sender@example.invalid>', 'To: ' + recipient, 'Subject: Private subject',
	'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8',
	'Content-Transfer-Encoding: 8bit', '', body
].join('\r\n');

async function setup(options = {}) {
	const calls = [];
	const logs = [];
	const saved = [];
	const context = vm.createContext({
		Response, TextDecoder, clearTimeout,
		setTimeout(fn, ms) {
			// Make a hung service time out on the next event loop turn.
			assert.equal(ms, 5000);
			return setTimeout(fn, 0);
		},
		console: Object.fromEntries(['info', 'log', 'warn', 'error'].map(level => [
			level, (...args) => logs.push(args.join(' '))
		]))
	});
	const modules = new Map();
	function mock(name, value = {}) {
		modules.set(name, new vm.SyntheticModule(['default'], function () {
			this.setExport('default', value);
		}, { context }));
	}
	async function load(name) {
		const source = readFileSync(join(__dirname, name + '.js'), 'utf8');
		const mod = new vm.SourceTextModule(source, { context, identifier: name });
		modules.set(name.replace('../src/', '../'), mod);
		await mod.link(id => {
			assert.ok(modules.has(id), 'Unexpected dependency ' + id);
			return modules.get(id);
		});
		await mod.evaluate();
		return mod.namespace;
	}
	mock('../service/verify-record-service');
	const { emailConst, settingConst, isDel } = await load('../src/const/entity-const');
	mock('../utils/email-utils', { formatText: text => text, htmlToText: text => text, getName: () => 'test' });
	await load('../src/service/ai-service');
	mock('postal-mime', (await import('postal-mime')).default);
	const settings = {
		receive: settingConst.receive.OPEN, noRecipient: settingConst.noRecipient.OPEN,
		aiCode: options.run ? settingConst.aiCode.OPEN : settingConst.aiCode.CLOSE,
		...options.settings
	};
	mock('../service/setting-service', { query: async () => settings });
	mock('../service/account-service', {
		selectByEmailIncludeDel: async () => options.unassigned ? null : { userId: 1, accountId: 2 }
	});
	mock('../service/user-service', { selectByIdIncludeDel: async () => ({ email: recipient }) });
	mock('../service/role-service', {
		selectByUserId: async () => ({}), hasAvailDomainPerm: () => !options.denyDomain, isBanEmail: () => false
	});
	mock('../service/email-service', {
		async receive(_, params) {
			calls.push('insert');
			assert.equal(params.status, emailConst.status.SAVING);
			saved.push({ ...params, emailId: 11 });
			return saved[0];
		},
		async completeReceive(_, status, id) {
			calls.push('finalize');
			assert.equal(id, saved[0].emailId);
			if (options.missingRow) return undefined;
			return Object.assign(saved[0], { status, isDel: isDel.NORMAL });
		}
	});
	mock('../service/appleauto-service', { async relay() { calls.push('ignored by plugin'); } });
	mock('../service/telegram-service', { async sendEmailToBot() { calls.push('notification'); } });
	mock('../const/constant');
	mock('../utils/file-utils');
	mock('../service/att-service');
	const { email } = await load('../src/email/email');
	const message = {
		to: recipient,
		raw: new ReadableStream({
			start(controller) {
				for (const byte of new TextEncoder().encode(raw)) controller.enqueue(Uint8Array.of(byte));
				controller.close();
			}
		}),
		setReject: reason => calls.push('reject: ' + reason),
		forward: async () => calls.push('forward')
	};
	const deliver = () => email(message, { admin: 'admin@example.invalid', ai: { run: options.run } });
	return { deliver, settings, saved, logs, calls, emailConst, settingConst, isDel };
}

test('a plugin declining mail does not discard the inbox record or split UTF-8', async () => {
	const s = await setup();
	await s.deliver();
	assert.deepEqual(s.calls, ['insert', 'finalize', 'ignored by plugin']);
	assert.equal(s.saved[0].text.trimEnd(), body);
	assert.equal(s.saved[0].status, s.emailConst.status.RECEIVE);
	assert.equal(s.saved[0].isDel, s.isDel.NORMAL);
	assert.match(s.logs.join(), /delivery=stored mailbox=inbox/);
});

test('provider error leaves catch-all mail visible without logging private content', async () => {
	const s = await setup({ unassigned: true, run: async () => {
		throw Object.assign(new Error('Private subject ' + recipient), { status: 503 });
	} });
	await s.deliver();
	assert.equal(s.saved[0].status, s.emailConst.status.NOONE);
	assert.equal(s.saved[0].accountId, 0);
	assert.equal(s.saved[0].text.trimEnd(), body);
	assert.equal(s.saved[0].code, '');
	assert.match(s.logs.join(), /ai=failed status=503/);
	assert.match(s.logs.join(), /delivery=stored mailbox=unassigned/);
	assert.doesNotMatch(s.logs.join(), /Private subject|example\.invalid|通知正文/);
});

for (const [reason, settings] of [['timeout', {}], ['unavailable', { aiCodeFilter: true }]]) {
	test('AI ' + reason + ' saves exactly once and stays local', { timeout: 2000 }, async () => {
		const s = await setup({ settings, run: () => new Promise(() => {}) });
		Object.assign(s.settings, {
			tgBotStatus: s.settingConst.tgBotStatus.OPEN, tgChatId: 'mock',
			forwardStatus: s.settingConst.forwardStatus.OPEN, forwardEmail: 'mock@example.invalid'
		});
		await s.deliver();
		assert.deepEqual(s.calls, ['insert', 'finalize']);
		assert.equal(s.saved[0].text.trimEnd(), body);
		assert.equal(s.saved[0].code, '');
		assert.ok(s.logs.some(line => line.includes('ai=' + reason)));
		assert.match(s.logs.join(), /delivery=local_only/);
	});
}

test('a forwarding rule cannot suppress local storage', async () => {
	const s = await setup();
	s.settings.ruleType = s.settingConst.ruleType.RULE;
	s.settings.ruleEmail = 'other@example.invalid';
	await s.deliver();
	assert.deepEqual(s.calls, ['insert', 'finalize']);
});

test('blocked content, unauthorized domains and closed catch-all still reject before storage', async () => {
	for (const options of [{ settings: { blackContent: '通知正文' } }, { denyDomain: true }, { unassigned: true }]) {
		const s = await setup(options);
		s.settings.noRecipient = s.settingConst.noRecipient.CLOSE;
		await s.deliver();
		assert.equal(s.calls.length, 1);
		assert.match(s.calls[0], /^reject:/);
		assert.equal(s.saved.length, 0);
	}
});

test('an unconfirmed database write never reports success or calls plugins', async () => {
	const s = await setup({ missingRow: true });
	await assert.rejects(s.deliver(), /finalization/);
	assert.deepEqual(s.calls, ['insert', 'finalize']);
	assert.doesNotMatch(s.logs.join(), /delivery=stored/);
});
