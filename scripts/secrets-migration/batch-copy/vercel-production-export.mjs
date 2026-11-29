import {
  API_BASE,
  PROJECT_ID,
  INFISICAL_REFERENCE,
  infisicalStoredForm,
  serializationParity,
  utf8Parity,
  bytesEqual,
} from '../runtime-copy/src/core.mjs';

// The one environment slug both the destination path and every Infisical request name. The
// project's environments are `development`, `staging` and `production`; `prod` is not a slug.
export const INFISICAL_ENVIRONMENT = 'production';
export const WRITER_TOKEN_ENV = 'STEP1_WRITER_TOKEN';

export const OUTCOMES = Object.freeze([
  'created_equal',
  'exists_equal',
  'exists_differs',
  'failed',
]);

const MAX_VALUE_BYTES = 65_536;
const MAX_RESPONSE_BYTES = 1_048_576;
const FETCH_TIMEOUT_MS = 15_000;
const NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

// Vercel's build environment. Every name here is injected by the platform or by the builder's
// Linux shell, never defined on the project, so it is not a migration source. Prefixes cover the
// platform namespaces; the exact names cover the shell and Node variables a builder adds.
const PLATFORM_PREFIXES = Object.freeze([
  'VERCEL_',
  'NX_',
  'TURBO_',
  'NPM_',
  'PNPM_',
  'COREPACK_',
  'LC_',
  'NEXT_TELEMETRY_',
  'npm_',
  'pnpm_',
  'nvm_',
]);
const PLATFORM_NAMES = new Set([
  '_',
  'CI',
  'GITHUB_TOKEN',
  'HOME',
  'HOSTNAME',
  'LANG',
  'LANGUAGE',
  'LOGNAME',
  'NEXT_PHASE',
  'NEXT_RUNTIME',
  'NODE_ENV',
  'NODE_OPTIONS',
  'NODE_PATH',
  'OLDPWD',
  'PATH',
  'PWD',
  'SHELL',
  'SHLVL',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'TZ',
  'USER',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'XDG_STATE_HOME',
]);

// The STS cutover provisions its own signing, login and bootstrap credentials, and a secret a
// customer supplied is never ours to copy. Either one is listed as an exclusion, never written;
// login and bootstrap credentials belong to the STS/UTS cutover, which owns those values.
const STS_UTS_CREDENTIAL = /^(?:STS|UTS)_[A-Z0-9_]*?(?:KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY)$/;
const CUSTOMER_SECRET = /^CUSTOMER_/;

function ownData(record, key) {
  if (record === null || typeof record !== 'object') return undefined;
  const field = Object.getOwnPropertyDescriptor(record, key);
  return field?.enumerable && Object.hasOwn(field, 'value') ? field.value : undefined;
}

function cancel(stream) {
  // Do not let a stalled cancellation delay the verdict.
  void stream?.cancel().catch(() => {});
}

// Bounded body read. Too large, reset, timed out or otherwise unreadable -> undefined, never a
// thrown parser error that could quote a value.
async function readBoundedJson(body) {
  if (!body) return undefined;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const reader = body.getReader();
  let text = '';
  let size = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        try {
          return JSON.parse(text + decoder.decode());
        } catch {
          return undefined;
        }
      }
      try {
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) return undefined;
        text += decoder.decode(value, { stream: true });
      } finally {
        value.fill(0);
      }
    }
  } finally {
    if (!complete) cancel(reader);
    reader.releaseLock();
  }
}

/** Why a build-environment name is not a source, or undefined when the export copies it. */
export function exclusionReason(name) {
  if (name === WRITER_TOKEN_ENV) return 'writer_token';
  for (const prefix of PLATFORM_PREFIXES) if (name.startsWith(prefix)) return 'platform_variable';
  if (PLATFORM_NAMES.has(name)) return 'platform_variable';
  if (STS_UTS_CREDENTIAL.test(name)) return 'sts_uts_credential';
  if (CUSTOMER_SECRET.test(name)) return 'customer_secret';
  if (!NAME.test(name)) return 'unsupported_name';
  return undefined;
}

/**
 * Split one build environment into the names the export copies and the names it refuses. Sorted,
 * so two runs of one project print identical receipts.
 */
export function enumerateExportNames(env) {
  const names = [];
  const excluded = [];
  for (const name of Object.keys(env ?? {}).sort()) {
    const reason = exclusionReason(name);
    if (reason === undefined) names.push(name);
    else excluded.push({ name, reason });
  }
  return { names, excluded };
}

/** The Infisical folder of one Vercel project's production variables. */
export function secretFolder(project) {
  return `/migration-temp/vercel/${project}/${INFISICAL_ENVIRONMENT}`;
}

/** The Create-only destination of one source name, verbatim name included. */
export function destinationFor(project, name) {
  return `${secretFolder(project)}/${name}`;
}

function sameValue(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = utf8Parity(left);
  const b = utf8Parity(right);
  try {
    return a.ok && b.ok && bytesEqual(a.bytes, b.bytes);
  } finally {
    a.bytes.fill(0);
    b.bytes.fill(0);
  }
}

// Infisical normalizes on create and expands references at create time. A value either of those
// would change is refused rather than stored altered.
function storable(value) {
  if (value.length === 0 || value.length > MAX_VALUE_BYTES) return false;
  if (infisicalStoredForm(value) !== value) return false;
  if (INFISICAL_REFERENCE.test(value)) return false;
  return utf8Parity(value).ok;
}

async function requestJson({ fetchImpl, accessToken, method, url, body, statuses }) {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const headers = { authorization: `Bearer ${accessToken}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetchImpl(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    redirect: 'manual',
    signal,
  });
  const { status } = response;
  if (response.redirected || signal.aborted || !statuses.includes(status)) {
    cancel(response.body);
    return { status: 0 };
  }
  const reply = await readBoundedJson(response.body);
  if (signal.aborted) return { status: 0 };
  return { status, reply: reply === null || typeof reply !== 'object' ? undefined : reply };
}

function secretValueOf(reply) {
  const secret = ownData(reply, 'secret');
  const record = secret !== null && typeof secret === 'object' ? secret : reply;
  const value = ownData(record, 'secretValue');
  return typeof value === 'string' ? value : undefined;
}

async function readSecret(context, name) {
  const query = new URLSearchParams({
    projectId: PROJECT_ID,
    environment: INFISICAL_ENVIRONMENT,
    secretPath: secretFolder(context.project),
    type: 'shared',
    viewSecretValue: 'true',
    expandSecretReferences: 'false',
    includeImports: 'false',
  });
  const reply = await requestJson({
    fetchImpl: context.fetchImpl,
    accessToken: context.accessToken,
    method: 'GET',
    url: `${API_BASE}/api/v4/secrets/${encodeURIComponent(name)}?${query}`,
    statuses: [200, 404],
  });
  if (reply.status === 404) return { kind: 'absent' };
  if (reply.status !== 200) return { kind: 'error' };
  const value = secretValueOf(reply.reply);
  return value === undefined ? { kind: 'error' } : { kind: 'value', value };
}

async function createSecret(context, name, value) {
  const secretPath = secretFolder(context.project);
  const bytes = utf8Parity(value).bytes;
  try {
    const body = JSON.stringify({
      projectId: PROJECT_ID,
      environment: INFISICAL_ENVIRONMENT,
      secretPath,
      secretValue: value,
      type: 'shared',
    });
    if (!serializationParity(body, bytes)) return 'error';
    const reply = await requestJson({
      fetchImpl: context.fetchImpl,
      accessToken: context.accessToken,
      method: 'POST',
      url: `${API_BASE}/api/v4/secrets/${encodeURIComponent(name)}`,
      body,
      statuses: [200, 400],
    });
    if (reply.status === 200) return 'created';
    if (reply.status !== 400) return 'error';
    // Infisical refuses a Create over an existing name with one exact message. Any other 400
    // (validation, reference, permission) is a failure, not an existing target.
    const duplicate = `Secret '${name}' already exists in path '${secretPath}' of environment '${INFISICAL_ENVIRONMENT}'`;
    return ownData(reply.reply, 'message') === duplicate ? 'exists' : 'error';
  } finally {
    bytes.fill(0);
  }
}

async function createFolder(context, path, name) {
  const reply = await requestJson({
    fetchImpl: context.fetchImpl,
    accessToken: context.accessToken,
    method: 'POST',
    url: `${API_BASE}/api/v2/folders`,
    body: JSON.stringify({
      workspaceId: PROJECT_ID,
      environment: INFISICAL_ENVIRONMENT,
      name,
      path,
    }),
    statuses: [200, 201, 400, 409, 422],
  });
  if (reply.status === 200 || reply.status === 201) return 'created';
  if (reply.status === 0) return 'error';
  const message = ownData(reply.reply, 'message');
  // A folder that already exists is the expected state of every run after the first.
  return typeof message === 'string' && /already exists/i.test(message) ? 'exists' : 'error';
}

/**
 * Create the destination folders, shallowest first. Infisical does not create them implicitly for
 * a secret, and the temporary identity's Create permission on /migration-temp covers them.
 */
async function ensureFolders(context) {
  const target = secretFolder(context.project);
  const parts = target.slice(1).split('/');
  let path = '/';
  let state = 'exists';
  for (const name of parts) {
    const created = await createFolder(context, path, name);
    if (created === 'error') return 'failed';
    if (created === 'created') state = 'created';
    path = path === '/' ? `/${name}` : `${path}/${name}`;
  }
  return state;
}

async function exportOne(context, name) {
  const value = ownData(context.env, name);
  if (typeof value !== 'string' || !storable(value)) return 'failed';

  const existing = await readSecret(context, name);
  if (existing.kind === 'error') return 'failed';
  if (existing.kind === 'value') {
    return sameValue(existing.value, value) ? 'exists_equal' : 'exists_differs';
  }

  const created = await createSecret(context, name, value);
  if (created === 'error') return 'failed';
  if (created === 'exists') {
    const raced = await readSecret(context, name);
    if (raced.kind !== 'value') return 'failed';
    return sameValue(raced.value, value) ? 'exists_equal' : 'exists_differs';
  }
  const readBack = await readSecret(context, name);
  if (readBack.kind !== 'value') return 'failed';
  return sameValue(readBack.value, value) ? 'created_equal' : 'failed';
}

/**
 * Copy every user-defined variable of one Vercel project's production build environment to
 * `/migration-temp/vercel/<project>/production/<NAME>`: one Create per absent name, never an
 * update, then one read-back compared to the source value in memory. A row never stops the next.
 * The returned receipts carry names and outcomes only.
 */
export async function runVercelProductionExport({ project, env, accessToken, fetchImpl }) {
  if (
    typeof project !== 'string' ||
    project === '' ||
    typeof accessToken !== 'string' ||
    accessToken === '' ||
    typeof fetchImpl !== 'function'
  ) {
    return { outcome: 'invalid_input', folders: 'skipped', receipts: [], excluded: [] };
  }
  const { names, excluded } = enumerateExportNames(env);
  if (names.length === 0)
    return { outcome: 'complete', folders: 'skipped', receipts: [], excluded };

  const context = { project, env, accessToken, fetchImpl };
  const folders = await ensureFolders(context);
  const scope = `vercel/${project}/${INFISICAL_ENVIRONMENT}`;
  const receipts = [];
  for (const name of names) {
    let outcome;
    try {
      outcome = folders === 'failed' ? 'failed' : await exportOne(context, name);
    } catch {
      outcome = 'failed';
    }
    receipts.push({ source: 'vercel', scope, name, outcome });
  }
  return { outcome: 'complete', folders, receipts, excluded };
}

export function failedCount(result) {
  return result.receipts.filter(receipt => receipt.outcome === 'failed').length;
}

/** Names-only receipt lines: one per source name, one per exclusion, then the counts. */
export function receiptLines(project, result) {
  const scope = `vercel/${project}/${INFISICAL_ENVIRONMENT}`;
  const lines = [`folders\t${scope}\t${result.folders}`];
  for (const receipt of result.receipts) {
    lines.push(`receipt\t${receipt.source}\t${scope}\t${receipt.name}\t${receipt.outcome}`);
  }
  for (const { name, reason } of result.excluded) {
    lines.push(`excluded\t${scope}\t${name}\t${reason}`);
  }
  const count = outcome => result.receipts.filter(receipt => receipt.outcome === outcome).length;
  lines.push(
    [
      'summary',
      scope,
      `names=${result.receipts.length}`,
      `created_equal=${count('created_equal')}`,
      `exists_equal=${count('exists_equal')}`,
      `exists_differs=${count('exists_differs')}`,
      `failed=${count('failed')}`,
      `excluded=${result.excluded.length}`,
    ].join('\t')
  );
  return lines;
}
