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

function versionTimeline(invoke) {
	const versions = invoke(['versions', 'list', '--json']);
	ensure(Array.isArray(versions) && versions.length > 0, 'Worker version history unavailable.');
	ensure(versions.every(v => uuid.test(v.id) && typeof v.metadata?.created_on === 'string' &&
		Number.isFinite(Date.parse(v.metadata.created_on))), 'Worker version history invalid.');
	const sorted = [...versions].sort((a, b) => a.metadata.created_on.localeCompare(b.metadata.created_on));
	ensure(new Set(sorted.map(v => v.id)).size === sorted.length, 'Duplicate worker version IDs.');
	if (sorted.length > 1) {
		ensure(sorted.at(-1).metadata.created_on !== sorted.at(-2).metadata.created_on,
			'Worker version order is ambiguous.');
	}
	return sorted;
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
		const etag = source.script.etag;
		let trusted = false;
		try {
			trusted = !!etag && etag === read(reviewedBase).resources.script?.etag;
		} catch {
			// The original reviewed version may have expired. Check deployed
			// release history instead; failures below still stop the release.
		}
		if (!trusted && etag) {
			const deployments = invoke(['deployments', 'list', '--json']);
			ensure(Array.isArray(deployments), 'Deployment history unavailable.');
			for (const deployment of deployments) {
				const versions = deployment.versions;
				if (!Array.isArray(versions) || versions.length !== 1 ||
					versions[0].percentage !== 100 || !uuid.test(versions[0].version_id) ||
					versions[0].version_id === id) continue;
				const previous = read(versions[0].version_id);
				if (/^cloud-mail-storage-[0-9a-f]{12}$/.test(previous.annotations?.['workers/tag'] || '') &&
					previous.resources.script?.etag === etag) {
					trusted = true;
					break;
				}
			}
		}
		ensure(trusted,
			'Active code does not match the reviewed base.');
	}
	console.log('Verified the current script and storage bindings.');
	if (!options.publish) return;
	ensure(options.ci === '1' && options.branch === 'main' && /^[0-9a-f]{40}$/i.test(options.commit),
		'Only publish through the configured production branch.');
	// Cloudflare inherits secrets from the most recently uploaded version, not
	// necessarily from the active one. Never publish from a different source.
	const beforeUpload = versionTimeline(invoke);
	ensure(beforeUpload.at(-1).id === id, 'Latest uploaded version is not the active deployment; secret inheritance is unsafe.');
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
		const afterUpload = versionTimeline(invoke);
		ensure(afterUpload.length >= 2 && afterUpload.at(-1).id === next && afterUpload.at(-2).id === id,
			'Worker versions changed during upload; secret inheritance could not be verified.');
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
		if (mode === '--build-check') {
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
