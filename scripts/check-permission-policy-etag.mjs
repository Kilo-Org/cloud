import { parsePermissionPolicyResponse } from './permission-policy-v2-contract.mjs';

// Match the web deployment identity pinned in services/sts/policy/web.yaml.
const VERCEL_TEAM_ID = 'team_ItxRShuUkJaEd9GmXMEEgunb';
const VERCEL_PROJECT_ID = 'prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR';
const PRODUCTION_HOST = 'app.kilo.ai';
const POLICY_CACHE_CONTROL = 'private, no-store, no-transform';
const STRONG_ETAG = /^"[A-Za-z0-9_-]{43}"$/;

async function verifyPreviewOrigin(hostname, apiToken) {
  const lookup = new URL(`https://api.vercel.com/v13/deployments/${encodeURIComponent(hostname)}`);
  lookup.searchParams.set('teamId', VERCEL_TEAM_ID);
  const response = await fetch(lookup, {
    headers: { Authorization: `Bearer ${apiToken}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200) return false;

  const deployment = await response.json();
  return (
    deployment?.url === hostname &&
    deployment.ownerId === VERCEL_TEAM_ID &&
    deployment.projectId === VERCEL_PROJECT_ID &&
    deployment.target === null &&
    deployment.customEnvironment == null &&
    deployment.deletedAt == null &&
    deployment.readyState === 'READY' &&
    (deployment.readySubstate == null || deployment.readySubstate === 'STAGED')
  );
}

const url = URL.parse(process.env.KILO_POLICY_PROBE_URL ?? '');
const token = process.env.KILO_POLICY_PROBE_TOKEN?.trim();
const bypass = process.env.KILO_POLICY_PROBE_BYPASS_SECRET?.trim();
const mode = process.env.KILO_POLICY_PROBE_MODE?.trim() || 'preview';
const pathMatch = url?.pathname.match(
  /^\/api\/organizations\/([\da-f-]{36})\/policy\/permission$/i
);
const organizationId = pathMatch?.[1].toLowerCase();
if (
  url?.protocol !== 'https:' ||
  url.port ||
  url.username ||
  url.password ||
  url.hash ||
  !organizationId ||
  url.searchParams.size !== 1 ||
  !['linux', 'macos'].includes(url.searchParams.get('os')) ||
  !token ||
  !['preview', 'production'].includes(mode)
) {
  console.error(
    'Set KILO_POLICY_PROBE_URL to the HTTPS permission endpoint and KILO_POLICY_PROBE_TOKEN to a member bearer.'
  );
  process.exit(1);
}

const apiToken = process.env.KILO_POLICY_PROBE_VERCEL_API_TOKEN?.trim();
const expectedOrganizationId =
  process.env.KILO_POLICY_PROBE_EXPECTED_ORGANIZATION_ID?.trim().toLowerCase();
const expectedSchemaVersion = Number(process.env.KILO_POLICY_PROBE_EXPECTED_SCHEMA_VERSION);
const expectedManagedValue = process.env.KILO_POLICY_PROBE_EXPECTED_MANAGED?.trim();
const expectedManaged =
  expectedManagedValue === 'true' ? true : expectedManagedValue === 'false' ? false : undefined;
const previousTag = process.env.KILO_POLICY_PROBE_PREVIOUS_ETAG?.trim();

if (previousTag && !STRONG_ETAG.test(previousTag)) {
  console.error('KILO_POLICY_PROBE_PREVIOUS_ETAG must be one quoted strong ETag.');
  process.exit(1);
}

if (mode === 'preview') {
  if (
    !/^[a-z0-9-]+\.vercel\.app$/.test(url.hostname) ||
    !apiToken ||
    apiToken === token ||
    apiToken === bypass ||
    previousTag
  ) {
    console.error(
      'Use a canonical Kilo web Preview with a separate KILO_POLICY_PROBE_VERCEL_API_TOKEN.'
    );
    process.exit(1);
  }

  if (!(await verifyPreviewOrigin(url.hostname, apiToken).catch(() => false))) {
    console.error(
      'The Vercel API did not verify a ready, canonical Preview of the Kilo web project.'
    );
    process.exit(1);
  }
} else if (
  url.hostname !== PRODUCTION_HOST ||
  apiToken ||
  bypass ||
  expectedOrganizationId !== organizationId ||
  ![1, 2].includes(expectedSchemaVersion) ||
  expectedManaged === undefined ||
  !(
    (expectedSchemaVersion === 1 && expectedManaged === false && !previousTag) ||
    (expectedSchemaVersion === 2 && expectedManaged === true && previousTag)
  )
) {
  console.error(
    'Production mode requires the exact app host, matching neutral or managed expectations, the prior neutral ETag for managed checks, and no Vercel or bypass credential.'
  );
  process.exit(1);
}

async function get(encoding, tag) {
  const headers = new Headers({ Authorization: `Bearer ${token}`, 'Accept-Encoding': encoding });
  if (tag) headers.set('If-None-Match', tag);
  if (bypass) headers.set('x-vercel-protection-bypass', bypass);
  const response = await fetch(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  const body = new Uint8Array(await response.arrayBuffer());
  return {
    status: response.status,
    tag: response.headers.get('ETag'),
    encoding: response.headers.get('Content-Encoding'),
    type: response.headers.get('Content-Type'),
    cache: response.headers.get('Cache-Control'),
    body,
    size: body.byteLength,
  };
}

try {
  const identity = await get('identity');
  const brotli = await get('br');
  const envelope = parsePermissionPolicyResponse(
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(identity.body)
  );
  if (
    identity.status !== 200 ||
    brotli.status !== 200 ||
    !STRONG_ETAG.test(brotli.tag ?? '') ||
    brotli.tag !== identity.tag ||
    identity.encoding !== null ||
    brotli.encoding !== null ||
    identity.type !== 'application/vnd.kilo.permission-policy+json' ||
    brotli.type !== 'application/vnd.kilo.permission-policy+json' ||
    brotli.cache !== POLICY_CACHE_CONTROL ||
    identity.cache !== POLICY_CACHE_CONTROL ||
    !Buffer.from(brotli.body).equals(Buffer.from(identity.body)) ||
    brotli.size === 0 ||
    !envelope ||
    envelope.organization_id !== organizationId ||
    (mode === 'production' &&
      (envelope.schema_version !== expectedSchemaVersion || envelope.managed !== expectedManaged))
  ) {
    console.error(
      `Expected the same strong ETag and unencoded 200 with Brotli or identity (status ${brotli.status}/${identity.status}).`
    );
    process.exit(1);
  }

  if (previousTag) {
    const transitioned = await get('br', previousTag);
    if (
      previousTag === brotli.tag ||
      transitioned.status !== 200 ||
      transitioned.tag !== brotli.tag ||
      transitioned.encoding !== null ||
      transitioned.type !== brotli.type ||
      transitioned.cache !== POLICY_CACHE_CONTROL ||
      !Buffer.from(transitioned.body).equals(Buffer.from(brotli.body))
    ) {
      console.error(
        `Expected the previous ETag to receive the current 200 representation (status ${transitioned.status}).`
      );
      process.exit(1);
    }
  }

  const conditional = await get('br', brotli.tag);
  if (
    conditional.status !== 304 ||
    conditional.tag !== brotli.tag ||
    conditional.encoding !== null ||
    conditional.type !== null ||
    conditional.cache !== POLICY_CACHE_CONTROL ||
    conditional.size !== 0
  ) {
    console.error(`Expected bodyless 304 with the same ETag (status ${conditional.status}).`);
    process.exit(1);
  }

  console.log(
    `Policy envelope: schema v${envelope.schema_version}, ${envelope.managed ? 'managed' : 'unmanaged'}.`
  );
  console.log(`Strong ETag: ${brotli.tag}`);
  if (previousTag) console.log('Pre-enrollment ETag transition: verified.');
  console.log(
    'Brotli negotiation: unencoded 200 with strong ETag; exact If-None-Match: 304 with the same ETag and no body.'
  );
} catch {
  console.error(
    'The permission endpoint probe could not complete an HTTPS request. Protected deployments may require KILO_POLICY_PROBE_BYPASS_SECRET.'
  );
  process.exit(1);
}
