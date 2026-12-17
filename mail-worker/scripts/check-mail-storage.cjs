// Read-only release check for the Worker selected by the project's Wrangler config.
// Keep version metadata in memory. Never echo Wrangler output or log binding values.
const { spawnSync } = require('node:child_process');
const { resolve } = require('node:path');
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function readWrangler(...args) {
	const cli = resolve('node_modules/wrangler/bin/wrangler.js');
	const p = spawnSync(process.execPath, [cli, ...args, '--json'], {
		stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30000
	});
	if (p.status !== 0) throw new Error('read-only command unavailable');
	try {
		return JSON.parse(p.stdout);
	} catch {
		throw new Error('no usable metadata');
	}
}

function inspect(read, baseId, candidateId) {
	function check(condition, label) {
		if (!condition) {
			console.error('Cannot confirm: ' + label);
			throw new Error(label);
		}
	}
	function version(id) {
		check(uuid.test(id), 'version id');
		const value = read('versions', 'view', id);
		check(value?.id === id && Array.isArray(value.resources?.bindings), 'version metadata');
		return value.resources;
	}
	function attached(resource, name, type) {
		return resource.bindings.some(b => b.name === name && b.type === type);
	}
	function summary(resource) {
		return [
			['db', 'd1'], ['kv', 'kv_namespace'], ['ai', 'ai'], ['assets', 'assets']
		].map(([name, type]) => name + '=' + (attached(resource, name, type) ? 'present' : 'absent')).join(' ');
	}
	const live = read('deployments', 'status').versions;
	check(live?.length === 1 && live[0].percentage === 100, 'split or missing deployment');
	const active = version(live[0].version_id);
	const base = version(baseId);
	const candidate = version(candidateId);
	console.log('Active bindings: ' + summary(active));
	console.log('Candidate bindings: ' + summary(candidate));
	check(attached(active, 'db', 'd1') && attached(active, 'kv', 'kv_namespace'), 'active storage');
	check(attached(active, 'ai', 'ai'), 'active AI binding');
	check(Boolean(base.script?.etag) && active.script?.etag === base.script.etag, 'active script differs or lacks an ETag');
	console.log('Active script ETag matches the base build.');
	const missing = !attached(candidate, 'db', 'd1') && !attached(candidate, 'kv', 'kv_namespace');
	check(missing, 'candidate storage needs separate comparison');
	console.log('Confirmed storage configuration gap. Do not promote the candidate.');
}

if (require.main === module) {
	try {
		console.log('Comparing the active deployment, base build and repair build (metadata only).');
		inspect(readWrangler, process.argv[2], process.argv[3]);
	} catch {
		console.error('Could not confirm the expected version and storage difference. Do not deploy.');
		process.exitCode = 1;
	}
}
module.exports = { inspect };
