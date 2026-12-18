import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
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
const baselineAction = process.env.KILO_POLICY_PROBE_BASELINE_ACTION?.trim();
const baselineFile = process.env.KILO_POLICY_PROBE_BASELINE_FILE?.trim();

if (mode === 'preview') {
  if (
    !/^[a-z0-9-]+\.vercel\.app$/.test(url.hostname) ||
    !apiToken ||
    apiToken === token ||
    apiToken === bypass ||
    baselineAction ||
    baselineFile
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
  !['capture', 'compare', 'transition'].includes(baselineAction) ||
  !baselineFile ||
  ((baselineAction === 'capture' || baselineAction === 'compare') &&
    (expectedSchemaVersion !== 1 || expectedManaged !== false)) ||
  (baselineAction === 'transition' && (expectedSchemaVersion !== 2 || expectedManaged !== true))
) {
  console.error(
    'Production mode requires the exact app host, matching baseline action and expected values, a baseline file, and no Vercel or bypass credential.'
  );
  process.exit(1);
}

const baselineKeys = [
  'body_sha256',
  'credential_sha256',
  'etag',
  'managed',
  'organization_id',
  'schema_version',
  'scope',
  'version',
];

function bodySha256(body) {
  return createHash('sha256').update(body).digest('hex');
}

async function baselineParentIsPrivate() {
  if (
    !isAbsolute(baselineFile) ||
    resolve(baselineFile) !== baselineFile ||
    typeof process.getuid !== 'function'
  ) {
    return false;
  }
  const parent = dirname(baselineFile);
  const [metadata, canonicalParent] = await Promise.all([lstat(parent), realpath(parent)]);
  return (
    metadata.isDirectory() &&
    !metadata.isSymbolicLink() &&
    canonicalParent === parent &&
    metadata.uid === process.getuid() &&
    (metadata.mode & 0o077) === 0
  );
}

function parseBaseline(body) {
  try {
    const baseline = JSON.parse(body);
    if (
      !baseline ||
      typeof baseline !== 'object' ||
      Object.keys(baseline).sort().join(',') !== baselineKeys.join(',') ||
      baseline.version !== 1 ||
      baseline.scope !== url.href ||
      baseline.organization_id !== organizationId ||
      baseline.schema_version !== 1 ||
      baseline.managed !== false ||
      !STRONG_ETAG.test(baseline.etag) ||
      !/^[\da-f]{64}$/.test(baseline.body_sha256) ||
      baseline.credential_sha256 !== bodySha256(token)
    ) {
      return null;
    }
    return baseline;
  } catch {
    return null;
  }
}

let baseline;
if (mode === 'production' && baselineAction === 'capture') {
  const privateParent = await baselineParentIsPrivate().catch(() => false);
  const exists = await lstat(baselineFile)
    .then(() => true)
    .catch(error => (error?.code === 'ENOENT' ? false : null));
  if (!privateParent || exists !== false) {
    console.error('Baseline capture requires a new file in a private canonical directory.');
    process.exit(1);
  }
} else if (mode === 'production') {
  baseline = await baselineParentIsPrivate()
    .then(async privateParent => {
      if (!privateParent) return null;
      const handle = await open(baselineFile, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const metadata = await handle.stat();
        if (
          !metadata.isFile() ||
          metadata.uid !== process.getuid() ||
          (metadata.mode & 0o077) !== 0
        ) {
          return null;
        }
        return parseBaseline(await handle.readFile('utf8'));
      } finally {
        await handle.close();
      }
    })
    .catch(() => null);
  if (!baseline) {
    console.error('Baseline comparison requires a valid mode-0600 capture for this exact scope.');
    process.exit(1);
  }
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
    body: new TextDecoder().decode(body),
    size: body.byteLength,
  };
}

try {
  const identity = await get('identity');
  const brotli = await get('br');
  const envelope = parsePermissionPolicyResponse(identity.body);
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
    brotli.body !== identity.body ||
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

  const currentBodySha256 = bodySha256(brotli.body);
  if (
    baselineAction === 'compare' &&
    (baseline.etag !== brotli.tag || baseline.body_sha256 !== currentBodySha256)
  ) {
    console.error('Expected the neutral control body and ETag to match its captured baseline.');
    process.exit(1);
  }

  if (baselineAction === 'transition') {
    const transitioned = await get('br', baseline.etag);
    if (
      baseline.etag === brotli.tag ||
      transitioned.status !== 200 ||
      transitioned.tag !== brotli.tag ||
      transitioned.encoding !== null ||
      transitioned.type !== brotli.type ||
      transitioned.cache !== POLICY_CACHE_CONTROL ||
      transitioned.body !== brotli.body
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

  if (baselineAction === 'capture') {
    const captured = {
      version: 1,
      scope: url.href,
      organization_id: organizationId,
      schema_version: 1,
      managed: false,
      etag: brotli.tag,
      body_sha256: currentBodySha256,
      credential_sha256: bodySha256(token),
    };
    const handle = await open(
      baselineFile,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600
    ).catch(() => null);
    if (!handle) {
      console.error('The neutral baseline could not be created safely.');
      process.exit(1);
    }
    try {
      await handle.writeFile(`${JSON.stringify(captured, null, 2)}\n`, 'utf8');
    } finally {
      await handle.close();
    }
  }

  console.log(
    `Policy envelope: schema v${envelope.schema_version}, ${envelope.managed ? 'managed' : 'unmanaged'}.`
  );
  console.log(`Strong ETag: ${brotli.tag}`);
  if (baselineAction) console.log(`Baseline evidence: ${baselineAction} verified.`);
  console.log(
    'Brotli negotiation: unencoded 200 with strong ETag; exact If-None-Match: 304 with the same ETag and no body.'
  );
} catch {
  console.error(
    'The permission endpoint probe could not complete an HTTPS request. Protected deployments may require KILO_POLICY_PROBE_BYPASS_SECRET.'
  );
  process.exit(1);
}
