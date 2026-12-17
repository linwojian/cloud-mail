// Migrate the retired original default without changing any other custom model.
const legacyModel = '@cf/meta/llama-3.1-8b-instruct';
export const defaultModel = '@cf/qwen/qwen3.8-27b';
const retryAfter = 5 * 60 * 1000;
let retired = null;

export function selectedModel(env) {
	const configured = typeof env.ai_model === 'string' ? env.ai_model.trim() : '';
	return !configured || configured === legacyModel ? defaultModel : configured;
}

export function retryPaused(env) {
	return retired !== null && retired.model === selectedModel(env) && Date.now() < retired.until;
}

// Only return a fixed diagnostic label to the authenticated settings page.
// Do not infer that a custom model works just because it is configured.
export function aiConfiguration(env) {
	if (typeof env.ai?.run !== 'function') return 'unbound';
	if (retryPaused(env)) return 'retired';
	return 'configured';
}

// Workers AI can throw an Error with a numeric prefix and no HTTP status.
// Never log arbitrary message text, model names, request IDs or payloads.
const failures = new Map([
	[5028, [410, 'retired']],
	[5007, [400, 'unavailable']],
	[3042, [404, 'unavailable']],
	[3036, [429, 'quota']],
	[3040, [429, 'capacity']],
	[3006, [413, 'size']],
	[3007, [408, 'timeout']],
	[3008, [408, 'aborted']],
	[5018, [403, 'access']],
	[5035, [403, 'plan']]
]);

export function recordFailure(env, error, stage) {
	const http = error?.status;
	let status = Number.isInteger(http) && http >= 400 && http <= 599 ? http : 'unknown';
	let reason = stage;
	if (stage === 'provider') {
		const prefix = typeof error?.message === 'string' ? /^(\d{4}):/.exec(error.message)?.[1] : undefined;
		const known = failures.get(error?.internalCode) || failures.get(Number(prefix));
		if (known && (status === 'unknown' || known[0] === status)) {
			[status, reason] = known;
		}
		// Pause only on an actual Gone response for this model. Timeouts, quota
		// limits and malformed responses must not turn off subsequent requests.
		if (status === 410) {
			reason = 'retired';
			retired = { model: selectedModel(env), until: Date.now() + retryAfter };
		}
	}
	console.warn('[Cloud-Mail] ai=failed status=' + status + ' reason=' + reason);
}
