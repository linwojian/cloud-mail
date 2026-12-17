const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, writeFileSync, existsSync } = require('node:fs');
const { release } = require('../scripts/storage-release.cjs');

const id = n => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const kvId = 'a'.repeat(32);
const opts = { publish: true, ci: '1', branch: 'main', commit: '0'.repeat(40) };

function simulate(change = {}) {
	const calls = [];
	let promoted = false;
	let temp;
	let uploadFile;
	function invoke(args, output) {
		const [area, action, ref] = args;
		calls.push(area + ' ' + action);
		if (area === 'deployments') {
			const conflict = change.race && temp;
			return { versions: [{ percentage: change.split ? 30 : 100, version_id: id(promoted ? 2 : conflict ? 3 : 1) }] };
		}
		if (action === 'view') {
			const candidate = ref === id(2);
			const bindings = [
				{ type: 'd1', name: 'db', id: id(candidate && change.db ? 200 : 100) },
				{ type: 'kv_namespace', name: 'kv', namespace_id: candidate && change.kv ? 'b'.repeat(32) : kvId },
				{ type: 'ai', name: 'ai' }, { type: 'assets', name: 'assets' },
				{ type: 'plain_text', name: 'test', text: candidate && change.variable ? 'changed' : 'ok' }
			].filter(b => b.name !== (candidate ? change.omit : change.missing));
			const script = {
				etag: ref === id(1) && change.manual ? 'unreviewed' : 'same',
				handlers: candidate && change.handler ? ['fetch'] : ['fetch', 'email']
			};
			return { id: ref, resources: { bindings, script } };
		}
		if (action === 'upload') {
			temp = args[args.indexOf('--config') + 1];
			uploadFile = output;
			const text = readFileSync(temp, 'utf8');
			assert.ok(text.includes('database_id = "' + id(100) + '"'));
			assert.ok(text.includes('id = "' + kvId + '"'));
			if (change.upload) throw new Error('upload failed');
			writeFileSync(output, JSON.stringify({ type: 'version-upload', worker_name: 'cloud-mail', version_id: id(2) }));
			return;
		}
		assert.equal(action, 'deploy');
		assert.equal(ref, id(2) + '@100%');
		promoted = true;
	}
	return {
		run: () => release(invoke, { ...opts, ...change.options }),
		calls,
		clean: () => {
			if (temp) assert.equal(existsSync(temp), false);
			if (uploadFile) assert.equal(existsSync(uploadFile), false);
		}
	};
}

test('read-only comparison never uploads', () => {
	const s = simulate({ options: { publish: false } });
	s.run();
	assert.deepEqual(s.calls, ['deployments status', 'versions view', 'versions view']);
});

test('only switches after storage, settings and traffic verification', () => {
	const s = simulate();
	s.run();
	s.clean();
	assert.deepEqual(s.calls.slice(-5), ['versions upload', 'versions view', 'deployments status', 'versions deploy', 'deployments status']);
});

for (const [label, change] of Object.entries({
	preview: { options: { branch: 'preview' } }, split: { split: true }, manual: { manual: true },
	missingDb: { missing: 'db' }, missingKv: { missing: 'kv' }, missingAi: { omit: 'ai' }, missingAssets: { omit: 'assets' },
	differentDb: { db: true }, differentKv: { kv: true }, changedSettings: { variable: true },
	missingMailHandler: { handler: true }, concurrentRelease: { race: true }, uploadFailure: { upload: true }
})) {
	test('stops without switching traffic on ' + label, () => {
		const s = simulate(change);
		assert.throws(s.run);
		assert.ok(!s.calls.includes('versions deploy'));
		s.clean();
	});
}
