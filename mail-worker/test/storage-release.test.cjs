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
	let anchored = false;
	let temp;
	let uploadFile;
	function invoke(args, output) {
		const [area, action, ref] = args;
		calls.push(area + ' ' + action);
		if (area === 'deployments' && action === 'list') {
			return [{ versions: change.historySplit
				? [{ version_id: id(4), percentage: 50 }, { version_id: id(6), percentage: 50 }]
				: [{ version_id: id(4), percentage: 100 }] }];
		}
		if (area === 'deployments' && action === 'status') {
			const conflict = change.race && temp;
			return { versions: [{ percentage: change.split ? 30 : 100, version_id: id(promoted ? 2 : conflict ? 3 : 1) }] };
		}
		if (area === 'versions' && action === 'list') {
			const item = (version_id, second) => ({
				id: version_id, metadata: { created_on: '2026-12-18T00:00:0' + second + '.000Z' }
			});
			const versions = [item(id(4), 1), item(id(1), 2)];
			if (change.newerUpload || (temp && change.uploadRace)) versions.push(item(id(5), 3));
			if (anchored && change.anchorRace) versions.push(item(id(8), 4));
			if (anchored) versions.push(item(id(7), 5));
			if (temp) versions.push(item(id(2), 6));
			if (temp && change.afterUploadRace) versions.push(item(id(6), 7));
			return versions;
		}
		if (action === 'view') {
			const candidate = ref === id(2);
			const bindings = [
				{ type: 'd1', name: 'db', id: id(candidate && change.db ? 200 : 100) },
				{ type: 'kv_namespace', name: 'kv', namespace_id: candidate && change.kv ? 'b'.repeat(32) : kvId },
				{ type: 'ai', name: 'ai' }, { type: 'assets', name: 'assets' },
				{ type: 'r2_bucket', name: 'object', bucket_name: candidate && change.bucket ? 'other' : 'same' },
				{ type: 'secret_text', name: 'APPLEAUTO_MAIL_UNLOCK_URL' },
				...(ref === id(7) && change.anchorExtra ? [{ type: 'secret_text', name: 'extra' }] : []),
				{ type: 'plain_text', name: 'test', text: candidate && change.variable ? 'changed' : 'ok' }
			].filter(b => b.name !== (candidate ? change.omit : change.missing));
			const script = {
				etag: ref === id(1) && change.manual ? 'unreviewed' :
					ref === id(1) && change.dashboard ? 'verified-after-secret-edit' :
					ref === id(4) && change.dashboard && !change.historyMismatch ? 'verified-after-secret-edit' : 'same',
				handlers: candidate && change.handler ? ['fetch'] : ['fetch', 'email']
			};
			return {
				id: ref,
				annotations: ref === id(4) && !change.historyNoTag
					? { 'workers/tag': 'cloud-mail-storage-0123456789ab' } : {},
				resources: { bindings, script }
			};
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
		run: () => release(invoke, { ...opts, ...change.options }, (activeId, names) => {
			calls.push('prepare anchor');
			assert.equal(activeId, id(1));
			assert.deepEqual(names, ['APPLEAUTO_MAIL_UNLOCK_URL']);
			if (change.anchorFailure) throw new Error('anchor failure');
			anchored = true;
			return id(7);
		}),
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
	assert.ok(s.calls.includes('versions list'));
	assert.deepEqual(s.calls.slice(-3), ['deployments status', 'versions deploy', 'deployments status']);
});

test('accepts an untagged secret edit only when code matches a previously deployed tagged release', () => {
	const s = simulate({ dashboard: true });
	s.run();
	s.clean();
	assert.ok(s.calls.includes('deployments list'));
	assert.ok(s.calls.includes('versions deploy'));
});

test('inherits secrets explicitly from the active version when a later upload exists', () => {
	const s = simulate({ newerUpload: true });
	s.run();
	s.clean();
	assert.ok(s.calls.includes('prepare anchor'));
	assert.ok(s.calls.includes('versions deploy'));
});

for (const [label, change] of Object.entries({
	untrustedOldCode: { dashboard: true, historyMismatch: true },
	untaggedHistory: { dashboard: true, historyNoTag: true },
	splitHistory: { dashboard: true, historySplit: true },
	anchorFailure: { newerUpload: true, anchorFailure: true },
	anchorRace: { newerUpload: true, anchorRace: true },
	anchorExtraSecret: { newerUpload: true, anchorExtra: true },
	uploadRace: { uploadRace: true },
	afterUploadRace: { afterUploadRace: true }
})) {
	test('refuses unsafe secret inheritance or untrusted history: ' + label, () => {
		const s = simulate(change);
		assert.throws(s.run);
		assert.ok(!s.calls.includes('versions deploy'));
		s.clean();
	});
}

for (const [label, change] of Object.entries({
	preview: { options: { branch: 'preview' } }, split: { split: true }, manual: { manual: true },
	missingDb: { missing: 'db' }, missingKv: { missing: 'kv' }, missingAi: { omit: 'ai' }, missingAssets: { omit: 'assets' },
	missingSecret: { omit: 'APPLEAUTO_MAIL_UNLOCK_URL' },
	differentDb: { db: true }, differentKv: { kv: true }, differentBucket: { bucket: true }, changedSettings: { variable: true },
	missingMailHandler: { handler: true }, concurrentRelease: { race: true }, uploadFailure: { upload: true }
})) {
	test('stops without switching traffic on ' + label, () => {
		const s = simulate(change);
		assert.throws(s.run);
		assert.ok(!s.calls.includes('versions deploy'));
		s.clean();
	});
}
