// Offline regression tests: synthetic messages and a mock webhook/KV only.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { webcrypto } = require('node:crypto');

const source = process.env.APPLEAUTO_TEST_SOURCE ||
	join(__dirname, '../src/service/appleauto-service.js');
const apple = 'noreply@apple.com';
const recipient = 'pending@example.invalid';
const endpoint = 'https://webhook.example.invalid/client/mailUnlock/mock';
const code = '741852';

async function fixture() {
	const requests = [];
	const logs = [];
	const values = new Map();
	const context = vm.createContext({
		crypto: webcrypto, TextEncoder, AbortController, URLSearchParams,
		setTimeout, clearTimeout, btoa,
		console: Object.fromEntries(['info', 'warn', 'error'].map(level => [
			level, (...args) => logs.push(args.join(' '))
		])),
		fetch: async (url, init) => {
			requests.push({ url, init });
			return { ok: true, status: 200, text: async () => '{"ret":1,"code":"OK"}' };
		}
	});
	const mod = new vm.SourceTextModule(readFileSync(source, 'utf8'), { context });
	await mod.link(() => { throw new Error('Unexpected import'); });
	await mod.evaluate();
	const env = {
		APPLEAUTO_ENABLED: '1',
		APPLEAUTO_ONLY_APPLE: '1',
		APPLEAUTO_MAIL_UNLOCK_URL: endpoint,
		kv: {
			async get(key) { return values.get(key) || null; },
			async put(key, value) { values.set(key, value); }
		}
	};
	const deliver = async ({ from = apple, to = recipient, subject = '', text = '',
		html = '', messageId = 'message-1', raw = '' } = {}) => {
		const parsedEmail = { from: { address: from }, subject, text, html, messageId };
		await mod.namespace.default.relay({
			env, parsedEmail, raw,
			message: { from, to }
		});
	};
	return { deliver, env, requests, logs };
}

const traditionalBody = '你好：你剛剛新增了電郵地址作為 Apple 帳户的附加電郵地址。' +
	'為驗證此電郵地址確實屬於你，請在電郵驗證頁輸入以下驗證碼：' + code +
	'。如有需要，請到 https://account.apple.com 查看。';

test('forwards a traditional Chinese Apple email address verification', async () => {
	const f = await fixture();
	await f.deliver({ subject: '驗證你的電郵地址', text: traditionalBody });
	assert.equal(f.requests.length, 1);
	const { url, init } = f.requests[0];
	const body = JSON.parse(init.body);
	assert.equal(url, endpoint);
	assert.equal(init.method, 'POST');
	assert.equal(body.mail_from, apple);
	assert.equal(body.rcpt_to, recipient);
	assert.equal(body.plain_body, traditionalBody);
	assert.match(f.logs.join(), /relay=success 200/);
	assert.doesNotMatch(f.logs.join(), /741852|example\.invalid/);
});

test('only documented Apple sender gains the new code path', async () => {
	const f = await fixture();
	await f.deliver({ from: 'sender@example.invalid', subject: '驗證你的電郵地址', text: traditionalBody });
	await f.deliver({ from: 'other@apple.com', subject: '驗證你的電郵地址', text: traditionalBody });
	assert.equal(f.requests.length, 0);
	assert.equal(f.logs.filter(line => line.includes('relay=not_applicable')).length, 2);
});

test('unrelated Apple messages and seven-digit numbers remain unselected', async () => {
	const f = await fixture();
	await f.deliver({ subject: 'Account notice', text: 'A message without a code.' });
	await f.deliver({ messageId: 'message-2', subject: 'Account notice', text: 'Reference 1234567.' });
	assert.equal(f.requests.length, 0);
});

test('previous two-factor notice still reaches the webhook', async () => {
	const f = await fixture();
	await f.deliver({ from: 'notice@icloud.com', subject: '双重认证已启用', text: 'Notice.' });
	assert.equal(f.requests.length, 1);
});

for (const path of ['/verify/email?key=synthetic', '/withdraw?key=synthetic']) {
	test('forwards documented unlock link ' + path.split('?')[0], async () => {
		const f = await fixture();
		await f.deliver({
			subject: 'Apple account notice',
			html: '<p>Continue: <a href="https://iforgot.apple.com' + path + '">open</a></p>'
		});
		assert.equal(f.requests.length, 1);
	});
}

test('HTML-only verification supplies a nonempty plain_body to AppleAutoPro', async () => {
	const f = await fixture();
	const html = '<p>驗證碼：<b>&#55;&#52;&#49;&#56;&#53;&#50;</b></p>';
	await f.deliver({ subject: '驗證你的電郵地址', html });
	assert.equal(f.requests.length, 1);
	const payload = JSON.parse(f.requests[0].init.body);
	assert.equal(payload.plain_body, html);
	assert.equal(payload.html_body, html);
});

test('generic Apple footer links do not cause two recipients or distinct messages to be discarded', async () => {
	const f = await fixture();
	await f.deliver({ subject: '驗證你的電郵地址', text: traditionalBody, messageId: 'shared-id' });
	await f.deliver({ subject: '驗證你的電郵地址', text: traditionalBody, messageId: 'shared-id' });
	await f.deliver({ subject: '驗證你的電郵地址', text: traditionalBody, messageId: 'shared-id', to: 'other@example.invalid' });
	await f.deliver({ subject: '驗證你的電郵地址', text: traditionalBody, messageId: 'new-id' });
	assert.equal(f.requests.length, 3);
	assert.equal(f.logs.filter(line => line.includes('relay=duplicate')).length, 1);
});

test('a missing or disabled endpoint sends nothing', async () => {
	const f = await fixture();
	f.env.APPLEAUTO_ENABLED = '0';
	await f.deliver({ subject: '驗證你的電郵地址', text: traditionalBody });
	f.env.APPLEAUTO_ENABLED = '1';
	f.env.APPLEAUTO_MAIL_UNLOCK_URL = '';
	await f.deliver({ subject: '驗證你的電郵地址', text: traditionalBody });
	assert.equal(f.requests.length, 0);
});

test('real MIME decoding preserves the Apple verification text and destination', async () => {
	const PostalMime = (await import('postal-mime')).default;
	const raw = [
		'From: Apple <' + apple + '>',
		'To: ' + recipient,
		'Subject: Apple verification code',
		'Message-ID: <synthetic@example.invalid>',
		'MIME-Version: 1.0',
		'Content-Type: text/plain; charset=UTF-8',
		'Content-Transfer-Encoding: 8bit',
		'',
		traditionalBody
	].join('\r\n');
	const parsed = await PostalMime.parse(raw);
	const f = await fixture();
	await f.deliver({ ...parsed, from: parsed.from.address, to: recipient, raw });
	assert.equal(f.requests.length, 1);
	const payload = JSON.parse(f.requests[0].init.body);
	assert.equal(payload.rcpt_to, recipient);
	assert.match(payload.plain_body, /741852/);
});

test('the real mail handler stores an unassigned Apple verification before relaying it', async () => {
	const PostalMime = (await import('postal-mime')).default;
	const events = [];
	const logs = [];
	const requests = [];
	const context = vm.createContext({
		crypto: webcrypto, TextEncoder, TextDecoder, Response, ReadableStream,
		AbortController, URLSearchParams, setTimeout, clearTimeout, btoa,
		console: Object.fromEntries(['info', 'log', 'warn', 'error'].map(level => [
			level, (...args) => logs.push(args.join(' '))
		])),
		fetch: async (url, init) => {
			events.push('relay');
			requests.push({ url, init });
			return { ok: true, status: 200, text: async () => '{"ret":1,"code":"OK"}' };
		}
	});
	const modules = new Map();
	const mock = (name, value = {}) => {
		modules.set(name, new vm.SyntheticModule(['default'], function () {
			this.setExport('default', value);
		}, { context }));
	};
	const load = async (path, name) => {
		const mod = new vm.SourceTextModule(readFileSync(join(__dirname, path), 'utf8'), { context });
		modules.set(name, mod);
		await mod.link(id => {
			assert.ok(modules.has(id), 'Unexpected dependency ' + id);
			return modules.get(id);
		});
		await mod.evaluate();
		return mod.namespace;
	};
	mock('../service/verify-record-service');
	const constants = await load('../src/const/entity-const.js', '../const/entity-const');
	mock('postal-mime', PostalMime);
	mock('../service/account-service', { selectByEmailIncludeDel: async () => null });
	mock('../service/setting-service', { query: async () => ({
		receive: constants.settingConst.receive.OPEN,
		noRecipient: constants.settingConst.noRecipient.OPEN
	}) });
	let saved;
	mock('../service/email-service', {
		async receive(_, params) {
			events.push('store');
			saved = { ...params, emailId: 11 };
			return saved;
		},
		async completeReceive(_, status) {
			events.push('finalize');
			assert.equal(status, constants.emailConst.status.NOONE);
			return { ...saved, status };
		}
	});
	mock('../service/ai-service', { extractCode: async () => '' });
	mock('../service/user-service');
	mock('../service/role-service');
	mock('../service/att-service');
	mock('../service/telegram-service');
	mock('../const/constant');
	mock('../utils/file-utils');
	mock('../utils/email-utils', { getName: () => 'test' });
	await load('../src/service/appleauto-service.js', '../service/appleauto-service');
	const { email } = await load('../src/email/email.js', '../email/email');
	const raw = [
		'From: Apple <' + apple + '>', 'To: ' + recipient,
		'Subject: Apple verification code', 'Message-ID: <integration@example.invalid>',
		'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8',
		'Content-Transfer-Encoding: 8bit', '', traditionalBody
	].join('\r\n');
	const pending = [];
	const env = {
		APPLEAUTO_ENABLED: '1', APPLEAUTO_ONLY_APPLE: '1', APPLEAUTO_MAIL_UNLOCK_URL: endpoint,
		kv: { get: async () => null, put: async () => {} }
	};
	await email({
		from: apple, to: recipient,
		raw: new ReadableStream({ start(controller) {
			controller.enqueue(new TextEncoder().encode(raw));
			controller.close();
		} }),
		setReject: () => { throw new Error('The message should not be rejected'); }
	}, env, { waitUntil: promise => pending.push(promise) });
	await Promise.all(pending);
	assert.deepEqual(events, ['store', 'finalize', 'relay']);
	assert.equal(requests.length, 1);
	assert.equal(JSON.parse(requests[0].init.body).rcpt_to, recipient);
	assert.match(JSON.parse(requests[0].init.body).plain_body, /741852/);
	assert.match(logs.join(), /delivery=stored mailbox=unassigned/);
	assert.doesNotMatch(logs.join(), /741852|example\.invalid/);
});
