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
		Response, TextDecoder, setTimeout, clearTimeout,
		Date: options.clock || Date,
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
		const source = readFileSync(join(__dirname, name.endsWith('.mjs') ? name : name + '.js'), 'utf8');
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
	await load('../src/service/security-notice.mjs');
	const { emailConst, settingConst, isDel } = await load('../src/const/entity-const');
	mock('../utils/email-utils', {
		formatText: text => text, htmlToText: text => text, getName: () => 'test',
		getDomain: email => email.split('@')[1] || ''
	});
	const health = await load('../src/service/ai-health');
	modules.set('./ai-health', modules.get('../service/ai-health'));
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
		async sendByCloudflareEmail(_, params) { calls.push('safe-notice'); if (options.onNotice) options.onNotice(params); return { data: { id: 'notice-test' } }; },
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
				for (const byte of new TextEncoder().encode(options.raw || raw)) controller.enqueue(Uint8Array.of(byte));
				controller.close();
			}
		}),
		setReject: reason => calls.push('reject: ' + reason),
		forward: async () => calls.push('forward')
	};
	const deliver = () => email(message, {
		admin: 'admin@example.invalid', ai: { run: options.run }, ai_model: options.aiModel, ...options.env
	});
	return { deliver, settings, saved, logs, calls, emailConst, settingConst, isDel, health };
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

for (const [scenario, run] of [
	['disabled analysis', undefined],
	['a handled provider failure', async () => { throw new Error('offline'); }],
	['a response after five seconds', async () => {
		await new Promise(resolve => setTimeout(resolve, 5100));
		return '{}';
	}]
]) {
	test('ordinary mail keeps configured notifications and forwarding with ' + scenario, { timeout: 15000 }, async () => {
		const s = await setup({ run });
		Object.assign(s.settings, {
			tgBotStatus: s.settingConst.tgBotStatus.OPEN, tgChatId: 'mock',
			forwardStatus: s.settingConst.forwardStatus.OPEN, forwardEmail: 'mock@example.invalid'
		});
		await s.deliver();
		assert.deepEqual(s.calls, ['insert', 'finalize', 'ignored by plugin', 'notification', 'forward']);
		assert.equal(s.saved.length, 1);
		assert.equal(s.saved[0].text.trimEnd(), body);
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

test('a corrupt optional rule cannot interrupt ordinary mail storage', async () => {
	let attempts = 0;
	const s = await setup({ settings: { aiCodeFilter: { invalid: true } }, run: async () => { attempts++; } });
	await s.deliver();
	assert.equal(attempts, 0);
	assert.equal(s.saved[0].text.trimEnd(), body);
	assert.match(s.logs.join(), /reason=settings.*delivery=stored/);
});

test('the inbox distinguishes disabled, filtered, and unbound analysis', async () => {
	let attempts = 0;
	const disabled = await setup();
	const unbound = await setup({ settings: { aiCode: disabled.settingConst.aiCode.OPEN } });
	const filtered = await setup({ settings: { aiCodeFilter: 'unrelated.invalid' }, run: async () => { attempts++; } });
	for (const [s, state] of [[disabled, 'disabled'], [unbound, 'unavailable reason=unbound'], [filtered, 'not_selected']]) {
		await s.deliver();
		assert.ok(s.logs.join().includes('ai=' + state));
		assert.equal(s.saved[0].isDel, s.isDel.NORMAL);
		assert.doesNotMatch(s.logs.join(), /example\.invalid|Private subject/);
	}
	assert.equal(attempts, 0);
});

test('the new model recognizes a synthetic mail and preserves delivery and forwarding', async () => {
	const code = '640291';
	const sample = raw.replace(body, 'Your verification code is ' + code + '.');
	let input;
	const s = await setup({ raw: sample, run: async (model, params) => {
		input = { model, params };
		return { choices: [{ message: { content: JSON.stringify({ code }) } }] };
	} });
	Object.assign(s.settings, {
		tgBotStatus: s.settingConst.tgBotStatus.OPEN, tgChatId: 'mock',
		forwardStatus: s.settingConst.forwardStatus.OPEN, forwardEmail: 'mock@example.invalid'
	});
	await s.deliver();
	assert.equal(input.model, '@cf/qwen/qwen3.8-27b');
	assert.equal(input.params.response_format.type, 'json_object');
	assert.equal(input.params.chat_template_kwargs.enable_thinking, false);
	assert.match(input.params.messages[1].content, /640291/);
	assert.equal(s.saved[0].code, code);
	assert.deepEqual(s.calls, ['insert', 'finalize', 'ignored by plugin', 'notification', 'forward']);
	assert.doesNotMatch(s.logs.join(), /640291|Private subject|example\.invalid/);
});

test('legacy and empty defaults migrate, while other configured models stay unchanged', async () => {
	const s = await setup();
	const newModel = '@cf/qwen/qwen3.8-27b';
	assert.equal(s.health.selectedModel({}), newModel);
	assert.equal(s.health.selectedModel({ ai_model: '@cf/meta/llama-3.1-8b-instruct' }), newModel);
	assert.equal(s.health.selectedModel({ ai_model: 'custom-model' }), 'custom-model');
});

test('a custom model retains its original request format', async () => {
	let actual;
	const s = await setup({ aiModel: 'custom-model', run: async (model, params) => {
		actual = { model, params };
		return { response: '{"code":"123456"}' };
	} });
	await s.deliver();
	assert.equal(actual.model, 'custom-model');
	assert.equal(actual.params.max_tokens, 32);
	assert.equal(actual.params.response_format, undefined);
	assert.equal(s.saved[0].code, '123456');
});

for (const [name, result, expected] of [
	['legacy text response', { response: '{"code":"123456"}' }, '123456'],
	['chat response with an empty legacy field', { response: '', choices: [{ message: { content: '{"code":"654321"}' } }] }, '654321'],
	['structured object response', { response: { code: 'ABC123' } }, 'ABC123'],
	['no code', { choices: [{ message: { content: '{"code":""}' } }] }, ''],
	['code with spaces', { response: '{"code":"12 34"}' }, ''],
	['code too long', { response: '{"code":"123456789"}' }, ''],
	['malformed response', { choices: [{ message: { content: 'not json' } }] }, '']
]) {
	test('AI handles ' + name + ' without interrupting mail storage', async () => {
		const s = await setup({ run: async () => result });
		await s.deliver();
		assert.equal(s.saved[0].code, expected);
		assert.equal(s.saved[0].status, s.emailConst.status.RECEIVE);
		assert.equal(s.saved[0].isDel, s.isDel.NORMAL);
		assert.doesNotMatch(s.logs.join(), /ABC123|123456789|Private subject|example\.invalid/);
	});
}

for (const [name, reason, provider] of [
	['retired', /status=410 reason=retired/, async () => { throw new Error('5028: private detail'); }],
	['quota', /status=429 reason=quota/, async () => { throw { internalCode: 3036 }; }],
	['capacity', /status=429 reason=capacity/, async () => { throw new Error('3040: private detail'); }],
	['timeout', /status=408 reason=timeout/, async () => { throw new Error('3007: private detail'); }],
	['upstream', /status=503 reason=provider/, async () => { throw { status: 503, message: '5028: private detail' }; }],
	['unknown', /status=unknown reason=provider/, async () => { throw new Error('9876: private detail'); }],
	['invalid response', /status=unknown reason=response/, async () => '5028: private detail']
]) {
	test('ordinary mail survives ' + name + ' without disclosing private fields', async () => {
		const s = await setup({ run: provider, unassigned: true });
		await s.deliver();
		assert.match(s.logs.join(), reason);
		assert.doesNotMatch(s.logs.join(), /example\.invalid|private detail|9876|Private subject|通知正文/);
		assert.equal(s.health.retryPaused({}), name === 'retired');
		assert.equal(s.saved[0].status, s.emailConst.status.NOONE);
		assert.equal(s.saved[0].isDel, s.isDel.NORMAL);
	});
}

test('a confirmed retirement pauses only that model and expires automatically', async () => {
	let now = 1000;
	let attempts = 0;
	const s = await setup({ clock: { now: () => now }, run: async () => { attempts++; return '{}'; } });
	const env = { ai: { run: () => {} } };
	const other = { ...env, ai_model: 'offline-test' };
	assert.equal(s.health.aiConfiguration({}), 'unbound');
	assert.equal(s.health.aiConfiguration(env), 'configured');
	assert.equal(s.health.aiConfiguration(other), 'configured');
	assert.equal(s.health.retryPaused(env), false);
	s.health.recordFailure(env, { status: 410 }, 'provider');
	assert.equal(s.health.retryPaused(other), false);
	await s.deliver();
	assert.equal(attempts, 0);
	assert.match(s.logs.join(), /ai=unavailable reason=retired.*delivery=stored/);
	now += 300000;
	assert.equal(s.health.retryPaused(env), false);
});

test('security notice runs only after storage and contains fixed content', async () => {
 const s = await setup({unassigned:true, raw: raw.replace('sender@example.invalid','noreply@apple.com').replace('Private subject','Verify your email 123456'),
 env:{ SECURITY_NOTICE_TO:'owner@example.com', SECURITY_NOTICE_FROM:'notice@example.invalid', SECURITY_NOTICE_DOMAIN:'example.invalid', email:{} },
 onNotice: params => {
  assert.equal(params.subject,'[Cloud Mail] Apple security notice');
  assert.doesNotMatch(JSON.stringify(params),/123456|inbox@example.invalid|Verify your email/);
 }});
 await s.deliver();
 assert.ok(s.calls.indexOf('safe-notice') > s.calls.indexOf('finalize'));
 assert.match(s.logs.join(),/SecurityNotice.*sent/);
});
