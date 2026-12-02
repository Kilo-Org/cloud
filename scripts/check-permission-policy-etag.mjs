const url = URL.parse(process.env.KILO_POLICY_PROBE_URL ?? '');
const token = process.env.KILO_POLICY_PROBE_TOKEN;
if (
  url?.protocol !== 'https:' ||
  url.username ||
  url.password ||
  url.hash ||
  !/^\/api\/organizations\/[\da-f-]{36}\/policy\/permission$/i.test(url.pathname) ||
  url.searchParams.size !== 1 ||
  !['linux', 'macos'].includes(url.searchParams.get('os')) ||
  !token
) {
  console.error(
    'Set KILO_POLICY_PROBE_URL to the HTTPS permission endpoint and KILO_POLICY_PROBE_TOKEN to a member bearer.'
  );
  process.exit(1);
}

async function get(encoding, tag) {
  const headers = new Headers({ Authorization: `Bearer ${token}`, 'Accept-Encoding': encoding });
  if (tag) headers.set('If-None-Match', tag);
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  if (bypass) headers.set('x-vercel-protection-bypass', bypass);
  const response = await fetch(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  return {
    status: response.status,
    tag: response.headers.get('ETag'),
    encoding: response.headers.get('Content-Encoding'),
    type: response.headers.get('Content-Type'),
    size: (await response.arrayBuffer()).byteLength,
  };
}

try {
  const identity = await get('identity');
  const brotli = await get('br');
  if (
    identity.status !== 200 ||
    brotli.status !== 200 ||
    !/^"[A-Za-z0-9_-]{43}"$/.test(brotli.tag ?? '') ||
    brotli.tag !== identity.tag ||
    brotli.encoding !== null ||
    brotli.type !== 'application/vnd.kilo.permission-policy+json' ||
    brotli.size === 0
  ) {
    console.error(
      `Expected the same strong ETag and unencoded 200 with Brotli or identity (status ${brotli.status}/${identity.status}).`
    );
    process.exit(1);
  }

  const conditional = await get('br', brotli.tag);
  if (conditional.status !== 304 || conditional.tag !== brotli.tag || conditional.size !== 0) {
    console.error(`Expected bodyless 304 with the same ETag (status ${conditional.status}).`);
    process.exit(1);
  }
  console.log(
    'Brotli negotiation: unencoded 200 with strong ETag; exact If-None-Match: 304 with the same ETag and no body.'
  );
} catch {
  console.error('The permission endpoint probe could not complete an HTTPS request.');
  process.exit(1);
}
