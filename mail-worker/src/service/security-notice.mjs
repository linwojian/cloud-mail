// A notification-only path. Never forward original message data.
const emailPattern = /^[^\s@,<>]+@[^\s@,<>]+$/;
const securitySubject = /security|verify|verification|password|account.*lock|locked.*account|two.factor|two.step|安全|验证|驗證|密碼|密码|锁定|鎖定|雙重|双重|两步|兩步/i;
const domainOf = value => typeof value === 'string' && emailPattern.test(value.trim()) ? value.trim().split('@').pop().toLowerCase() : '';

export async function sendSecurityNotice({env, sender, recipient, subject, ownerMailbox, send, log=console.info}) {
 const from = String(env.SECURITY_NOTICE_FROM || '').trim();
 const to = String(env.SECURITY_NOTICE_TO || '').trim();
 const domain = String(env.SECURITY_NOTICE_DOMAIN || '').trim().toLowerCase();
 if (!emailPattern.test(from) || !emailPattern.test(to) || !domain || from.toLowerCase() === to.toLowerCase()) return 'disabled';
 const senderDomain = domainOf(sender);
 if (!ownerMailbox || domainOf(recipient) !== domain || (senderDomain !== 'apple.com' && !senderDomain.endsWith('.apple.com')) || typeof subject !== 'string' || !securitySubject.test(subject)) return 'skipped';
 try {
   await send({from,to,subject:'[Cloud Mail] Apple security notice',text:'An Apple security-related message arrived in your Cloud Mail inbox. Open your authenticated Cloud Mail inbox to review it yourself.'});
   log('[SecurityNotice] delivery=sent');
   return 'sent';
 } catch {
   log('[SecurityNotice] delivery=failed');
   return 'failed';
 }
}
