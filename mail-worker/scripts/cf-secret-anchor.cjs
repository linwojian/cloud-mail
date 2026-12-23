// Create a zero-traffic version that references secrets from the active
// version. No secret values are read, logged, or sent to the build process.
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const bindingName = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

async function createAnchor({ id, names }, { account, token, request = fetch }) {
	if (!uuid.test(id) || !Array.isArray(names) || names.length === 0 ||
		new Set(names).size !== names.length || !names.every(n => typeof n === 'string' && bindingName.test(n)) ||
		!/^[0-9a-f]{32}$/i.test(account || '') || typeof token !== 'string' || !token) {
		throw new Error('Invalid request or missing build credentials');
	}
	const env = Object.create(null);
	for (const name of names) env[name] = { type: 'inherit', version_id: id };
	const url = 'https://api.cloudflare.com/client/v4/accounts/' + account +
		'/workers/workers/cloud-mail/versions/latest?deploy=false';
	const response = await request(url, {
		method: 'PATCH', redirect: 'error', signal: AbortSignal.timeout(30000),
		headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/merge-patch+json' },
		body: JSON.stringify({ env })
	});
	if (!response.ok) throw new Error('Cloudflare request failed');
	const result = await response.json();
	if (result.success !== true || !uuid.test(result.result?.id) || result.result.id === id)
		throw new Error('Cloudflare did not confirm an unpublished version');
	return result.result.id;
}

if (require.main === module) {
	(async () => {
		let input = '';
		for await (const chunk of process.stdin) {
			input += chunk;
			if (input.length > 65536) throw new Error('Request too large');
		}
		const id = await createAnchor(JSON.parse(input), {
			account: process.env.CLOUDFLARE_ACCOUNT_ID,
			token: process.env.CLOUDFLARE_API_TOKEN
		});
		process.stdout.write(JSON.stringify({ id }));
	})().catch(() => {
		process.stderr.write('Unable to prepare the active secret source.\n');
		process.exitCode = 1;
	});
}

module.exports = { createAnchor };
