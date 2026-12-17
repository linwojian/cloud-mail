// Run from mail-worker with the pinned Wrangler. Read the active deployment,
// never the newest uploaded version, which might be an unbound branch build.
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { readFileSync, writeFileSync, rmSync, mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Public base build recorded by Workers Builds on the reviewed main commit.
const reviewedBase = 'a2ce8d98-d395-41b2-b209-4d785200f777';
const releaseTag = 'cloud-mail-storage-';
class CheckError extends Error {}
const ensure = (ok, message) => { if (!ok) throw new CheckError(message); };

function run(args, output) {
	const subprocess = spawnSync(process.execPath, [resolve('node_modules/wrangler/bin/wrangler.js'), ...args], {
		encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 600000, maxBuffer: 8 * 1024 * 1024,
		env: output ? { ...process.env, WRANGLER_OUTPUT_FILE_PATH: output, MAIL_STORAGE_CONFIG: 'ready' } : process.env
	});
	// Do not forward API responses or error details, which may contain private settings.
	ensure(subprocess.status === 0, 'Wrangler ' + args.slice(0, 2).join(' ') + ' failed.');
	if (args.includes('--json')) return JSON.parse(subprocess.stdout);
}

function storage(bindings) {
	const binding = (name, type) => {
		const entries = bindings.filter(b => b.name === name);
		ensure(entries.length === 1 && entries[0].type === type, 'Missing or ambiguous ' + name + ' binding.');
		return entries[0];
	};
	const db = binding('db', 'd1').id;
	const kv = binding('kv', 'kv_namespace').namespace_id;
	binding('ai', 'ai');
	binding('assets', 'assets');
	ensure(uuid.test(db) && /^[a-f0-9]{32}$/i.test(kv), 'D1 or KV identifier invalid.');
	return { db, kv };
}

function checkCandidate(before, after) {
	const a = storage(before.bindings);
	const b = storage(after.bindings);
	ensure(a.db === b.db && a.kv === b.kv, 'Storage destination changed.');
	const schema = resources => resources.bindings.map(item => item.type + ':' + item.name).sort().join('\n');
	ensure(schema(before) === schema(after), 'Binding names or types have changed.');
	const oldVars = before.bindings.filter(b => b.type === 'plain_text' || b.type === 'json');
	for (const v of oldVars) {
		const value = after.bindings.find(b => b.name === v.name && b.type === v.type);
		ensure(value && v.text === value.text && JSON.stringify(v.json) === JSON.stringify(value.json), 'Runtime variable changed.');
	}
	ensure(after.script?.handlers?.includes('email'), 'New version has no mail handler.');
	ensure(before.script.handlers.every(h => after.script.handlers.includes(h)), 'Missing handler.');
}

function release(invoke, options) {
	const active = () => {
		const list = invoke(['deployments', 'status', '--json']).versions;
		ensure(list?.length === 1 && list[0].percentage === 100 && uuid.test(list[0].version_id), 'Expected one active deployment.');
		return list[0].version_id;
	};
	const read = id => {
		ensure(uuid.test(id), 'Invalid version identifier.');
		const version = invoke(['versions', 'view', id, '--json']);
		ensure(version.id === id && Array.isArray(version.resources?.bindings), 'Version metadata missing.');
		return version;
	};
	const id = active();
	const current = read(id);
	const source = current.resources;
	const { db, kv } = storage(source.bindings);
	ensure(source.script?.handlers?.includes('email'), 'Expected the original email handler.');
	const settings = readFileSync('wrangler.toml', 'utf8');
	ensure(/^name\s*=\s*"cloud-mail"\s*$/m.test(settings), 'Unexpected Worker target.');
	ensure(/^keep_vars\s*=\s*true\s*$/m.test(settings) && !/^\s*\[\[(d1_databases|kv_namespaces)\]\]/m.test(settings),
		'Unexpected storage configuration. Check the source before deploying.');
	const lastTag = current.annotations?.['workers/tag'] || '';
	if (!/^cloud-mail-storage-[0-9a-f]{12}$/.test(lastTag)) {
		ensure(source.script.etag && source.script.etag === read(reviewedBase).resources.script?.etag,
			'Active code does not match the reviewed base.');
	}
	console.log('Verified the current script and storage bindings.');
	if (options.verifyDefault) {
		// Diagnostic build only. Do not log the model, secrets, IDs or Worker metadata.
		ensure(lastTag === 'cloud-mail-storage-78dbe8b9b9ec', 'Deployment has changed.');
		const model = source.bindings.find(b => b.name === 'ai_model');
		ensure(!model || (model.type === 'plain_text' && (!model.text || model.text === '@cf/meta/llama-3.1-8b-instruct')), 'Model selection cannot be confirmed as the legacy default.');
		console.log('Current deployment selects the retired default.');
		return;
	}
	if (!options.publish) return;
	ensure(options.ci === '1' && options.branch === 'main' && /^[0-9a-f]{40}$/i.test(options.commit),
		'Only publish through the configured production branch.');
	const config = 'wrangler-' + randomUUID() + '.toml';
	const work = mkdtempSync(join(tmpdir(), 'mail-check-'));
	const output = join(work, 'upload.ndjson');
	const extra = '\n[[d1_databases]]\nbinding = "db"\ndatabase_id = "' + db +
		'"\n\n[[kv_namespaces]]\nbinding = "kv"\nid = "' + kv + '"\n';
	let created = false;
	try {
		writeFileSync(config, settings + extra, { mode: 0o600, flag: 'wx' });
		created = true;
		invoke(['versions', 'upload', '--config', config, '--tag', releaseTag + options.commit.slice(0, 12)], output);
		const uploads = readFileSync(output, 'utf8').trim().split(/\r?\n/).map(row => JSON.parse(row))
			.filter(row => row.type === 'version-upload');
		ensure(uploads.length === 1 && uploads[0].worker_name === 'cloud-mail', 'Missing upload confirmation.');
		const next = uploads[0].version_id;
		checkCandidate(source, read(next).resources);
		ensure(active() === id && next !== id, 'Active version changed during checks.');
		console.log('Storage and application bindings verified before traffic switch.');
		invoke(['versions', 'deploy', next + '@100%', '--yes', '--config', config]);
		ensure(active() === next, 'Deployment was not confirmed. Check the dashboard.');
		console.log('New deployment confirmed.');
	} finally {
		if (created) rmSync(config, { force: true });
		rmSync(work, { recursive: true, force: true });
	}
}

if (require.main === module) {
	const mode = process.argv[2];
	const { WORKERS_CI: ci, WORKERS_CI_BRANCH: branch, WORKERS_CI_COMMIT_SHA: commit } = process.env;
	try {
		if (mode === '--verify-default') {
			release(run, { publish: false, verifyDefault: true });
		} else if (mode === '--build-check') {
			// Do not let an old default deploy command drop dashboard-only storage.
			if (ci === '1' && branch === 'main') {
				ensure(process.env.MAIL_STORAGE_CONFIG === 'ready', 'Use pnpm run deploy:mail in the production build settings.');
			} else if (ci === '1' && branch === 'fix/mail-delivery-isolation') {
				release(run, { publish: false });
			}
		} else {
			ensure(mode === '--check' || mode === '--publish', 'Use --check or --publish.');
			release(run, { ci, branch, commit, publish: mode === '--publish' });
		}
	} catch (error) {
		console.error(error instanceof CheckError ? error.message : 'Could not verify release metadata. Check Worker deployments.');
		process.exitCode = 1;
	}
}

module.exports = { release, checkCandidate, storage };
