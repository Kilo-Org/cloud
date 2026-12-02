import { EXPORT_ROOT, exportSecret } from './infisical-writer.mjs';

// One-shot export of a Worker's own secrets into Infisical. The Worker's fetch handler calls
// exportSecrets only when the URL ends with SECRET_EXPORT_PATH; every other request costs one
// string compare. The export answers only a POST to the exact path, inside the committed window,
// with a bearer whose SHA-256 is committed here and the writer token in a header. Anything else
// returns undefined and the Worker serves the request as usual, so the hook stays invisible.
// Only names on the Worker's own allowlist are read, and only string values. Per name: create
// (never overwrite), read back, compare in memory; a repeated request reports `exists_equal`.
// The response holds names and outcomes only; no value, header, error text or digest leaves here.

export const SECRET_EXPORT_PATH = '/__step1-secret-export';
export const RUN = Object.freeze({
  batchId: 'step1-cf-20261130',
  // SHA-256 of the one-time bearer; the operator holds the bearer.
  bearerSha256: 'f75f78d756b1c3e24ab96a61f51d9e893d881227980a80c41985c4abe606862b',
  windowStart: Date.parse('2026-11-30T09:00:00Z'),
  windowEnd: Date.parse('2026-11-30T11:00:00Z'),
});

/** The `secret_text` names each hooked Worker may export, by export folder (names only). */
export const ALLOWED = Object.freeze({
  'workers/cloud-agent-next': Object.freeze([
    'AGENT_ENV_VARS_PRIVATE_KEY',
    'BITBUCKET_TOKEN_CONTAINMENT_ORG_IDS',
    'CLOUD_AGENT_SENTRY_DSN',
    'CONTROL_PLANE_IDS',
    'GITHUB_APP_PRIVATE_KEY',
    'GITHUB_LITE_APP_PRIVATE_KEY',
    'GITHUB_TOKEN_CONTAINMENT_ORG_IDS',
    'INTERNAL_API_SECRET',
    'KILOCODE_TOKEN_CONTAINMENT_ORG_IDS',
    'MANAGED_SCM_CONTAINMENT_ORG_IDS',
    'NEXTAUTH_SECRET',
    'PER_SESSION_SANDBOX_ORG_IDS',
    'R2_ACCESS_KEY_ID',
    'R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID',
    'R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY',
    'R2_ENDPOINT',
    'R2_SECRET_ACCESS_KEY',
    'SSEC_KEY',
    'WORKTREE_CREATION_ENABLED_IDS',
  ]),
  'workers/kilo-code-review-worker': Object.freeze([
    'BACKEND_AUTH_TOKEN',
    'CALLBACK_TOKEN_SECRET',
    'INTERNAL_API_SECRET',
  ]),
  'workers/kilo-mcp': Object.freeze(['MCP_TOKEN_SECRET']),
  'workers/pages-dev': Object.freeze([
    'NOTEBOOK_CLOUD_APP_SESSION_KEYS',
    'PAGES_KILO_EXCHANGE_SECRET',
    'PAGES_SLACK_BOT_TOKEN',
    'PAGES_SLACK_SIGNING_SECRET',
  ]),
  'workers/kiloclaw': Object.freeze([
    'AGENT_ENV_VARS_PRIVATE_KEY',
    'FLY_API_TOKEN',
    'GATEWAY_TOKEN_SECRET',
    'GOOGLE_WORKSPACE_OAUTH_CLIENT_ID',
    'GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET',
    'GOOGLE_WORKSPACE_REFRESH_TOKEN_ENCRYPTION_KEY',
    'INTERNAL_API_SECRET',
    'KILOCLAW_INTERNAL_API_SECRET',
    'NEXTAUTH_SECRET',
    'NF_API_TOKEN',
    'NF_EDGE_HEADER_VALUE',
    'STREAM_CHAT_API_KEY',
    'STREAM_CHAT_API_SECRET',
  ]),
});
const TOKEN_HEADER = 'x-step1-writer-token';
const MAX_NAMES = 256;

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function sameText(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length && i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Copy the names in the request body (`{ "names": [...] }`) from `env` into
 * `/migration-temp/<folder>`. Resolves to undefined for every request that is not a valid export
 * request; the caller then serves it as usual. `options` is for tests.
 */
export async function exportSecrets(
  request,
  env,
  folder,
  { run = RUN, fetchImpl, sleep, now = Date.now } = {}
) {
  const open = () => {
    const time = now();
    return time >= run.windowStart && time < run.windowEnd;
  };
  if (request.method !== 'POST' || !open()) return;
  if (new URL(request.url).pathname !== SECRET_EXPORT_PATH) return;
  const auth = request.headers.get('authorization') ?? '';
  const token = request.headers.get(TOKEN_HEADER) ?? '';
  if (!auth.startsWith('Bearer ') || token.length === 0) return;
  if (!sameText(await sha256Hex(auth.slice('Bearer '.length)), run.bearerSha256)) return;
  if (!open()) return;
  // Authenticated: from here on the request is the operator's and always gets an answer.
  let names;
  try {
    names = (await request.json())?.names;
  } catch {
    names = undefined;
  }
  if (
    !Array.isArray(names) ||
    names.length === 0 ||
    names.length > MAX_NAMES ||
    new Set(names).size !== names.length ||
    !names.every(name => typeof name === 'string')
  ) {
    return new Response(null, { status: 400 });
  }
  const allowed = Object.hasOwn(ALLOWED, folder) ? ALLOWED[folder] : [];
  // No request starts after the window end, retries included, and no retry waits past it.
  const send = fetchImpl ?? ((url, init) => fetch(url, init));
  const bounded = (url, init) => (open() ? send(url, init) : Promise.reject(new Error('closed')));
  const wait = ms =>
    open() ? (sleep ?? (t => new Promise(r => setTimeout(r, t))))(ms) : Promise.resolve();
  const rows = {};
  for (const name of names) {
    if (!allowed.includes(name)) {
      rows[name] = 'not_allowed';
      continue;
    }
    // A secret_text binding is a string; anything else is never read or called.
    const value = open() ? Object.getOwnPropertyDescriptor(env, name)?.value : undefined;
    rows[name] =
      typeof value === 'string' && open()
        ? await exportSecret({
            name,
            secretPath: `${EXPORT_ROOT}/${folder}`,
            value,
            accessToken: token,
            fetchImpl: bounded,
            sleep: wait,
          })
        : 'failed';
  }
  return Response.json({ batchId: run.batchId, folder, rows });
}
