const test = require('node:test');
const assert = require('node:assert/strict');
const { createAnchor } = require('../scripts/cf-secret-anchor.cjs');

const active = '11111111-1111-1111-1111-111111111111';
const anchor = '22222222-2222-2222-2222-222222222222';
const account = 'a'.repeat(32);

test('requests explicit inheritance from the active version without deploying', async () => {
	let seen;
	const request = async (url, options) => {
		seen = { url, options };
		return { ok: true, json: async () => ({ success: true, result: { id: anchor } }) };
	};
	const result = await createAnchor({ id: active, names: ['FIRST_SECRET', 'SECOND_SECRET'] },
		{ account, token: 'test-token', request });
	assert.equal(result, anchor);
	assert.equal(seen.url, `https://api.cloudflare.com/client/v4/accounts/${account}/workers/workers/cloud-mail/versions/latest?deploy=false`);
	assert.equal(seen.options.method, 'PATCH');
	assert.equal(seen.options.redirect, 'error');
	assert.equal(seen.options.headers['Content-Type'], 'application/merge-patch+json');
	assert.deepEqual(JSON.parse(seen.options.body), { env: {
		FIRST_SECRET: { type: 'inherit', version_id: active },
		SECOND_SECRET: { type: 'inherit', version_id: active }
	} });
	assert.ok(!seen.options.body.includes('test-token'));
});

test('rejects missing credentials and invalid or duplicate binding names without making a request', async () => {
	let called = false;
	const request = async () => { called = true; };
	for (const [arg, creds] of [
		[{ id: active, names: ['SECRET'] }, { account, token: '' }],
		[{ id: 'bad', names: ['SECRET'] }, { account, token: 'token' }],
		[{ id: active, names: ['bad-name'] }, { account, token: 'token' }],
		[{ id: active, names: ['SECRET', 'SECRET'] }, { account, token: 'token' }],
		[{ id: active, names: ['SECRET'] }, { account: 'invalid', token: 'token' }]
	]) await assert.rejects(createAnchor(arg, { ...creds, request }));
	assert.equal(called, false);
});

test('rejects HTTP errors, API errors and unconfirmed version IDs', async () => {
	const badResponses = [
		{ ok: false },
		{ ok: true, json: async () => ({ success: false }) },
		{ ok: true, json: async () => ({ success: true, result: { id: active } }) },
		{ ok: true, json: async () => ({ success: true, result: { id: 'bad' } }) }
	];
	for (const response of badResponses) await assert.rejects(createAnchor(
		{ id: active, names: ['SECRET'] }, { account, token: 'token', request: async () => response }));
});
