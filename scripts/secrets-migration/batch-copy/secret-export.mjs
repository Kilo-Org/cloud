import { EXPORT_ROOT, SECRET_NAME, exportSecret } from './infisical-writer.mjs';

// One-shot export of a Worker's own secrets into Infisical. The Worker's fetch handler calls
// exportSecrets only when the URL ends with SECRET_EXPORT_PATH; every other request costs one
// string compare. The export answers only a POST to the exact path, inside the committed window,
// with a bearer whose SHA-256 is committed here and the writer token in a header. Anything else
// returns undefined and the Worker serves the request as usual, so the hook stays invisible.
// Per name: create (never overwrite), read back, compare in memory. The response holds names and
// outcomes only; no value, header, error text or digest leaves this module.

export const SECRET_EXPORT_PATH = '/__step1-secret-export';
export const RUN = Object.freeze({
  batchId: 'step1-cf-20261130',
  // SHA-256 of the one-time bearer; the operator holds the bearer.
  bearerSha256: 'f75f78d756b1c3e24ab96a61f51d9e893d881227980a80c41985c4abe606862b',
  windowStart: Date.parse('2026-11-30T09:00:00Z'),
  windowEnd: Date.parse('2026-11-30T11:00:00Z'),
});
const TOKEN_HEADER = 'x-step1-writer-token';
const EXCLUDED_PREFIX = /^(?:STS|UTS)_/;
const MAX_NAMES = 256;

let used = false;

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function sameText(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length && i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function validNames(names) {
  return (
    Array.isArray(names) &&
    names.length > 0 &&
    names.length <= MAX_NAMES &&
    new Set(names).size === names.length &&
    names.every(
      name => typeof name === 'string' && SECRET_NAME.test(name) && !EXCLUDED_PREFIX.test(name)
    )
  );
}

/** A `secret_text` binding's value, or a Secrets Store binding's value. */
async function readValue(env, name) {
  const binding = Object.getOwnPropertyDescriptor(env, name)?.value;
  if (typeof binding === 'string') return binding;
  if (binding !== null && typeof binding === 'object' && typeof binding.get === 'function') {
    return binding.get();
  }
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
  if (used || request.method !== 'POST' || !open()) return;
  if (new URL(request.url).pathname !== SECRET_EXPORT_PATH) return;
  const auth = request.headers.get('authorization') ?? '';
  const token = request.headers.get(TOKEN_HEADER) ?? '';
  if (!auth.startsWith('Bearer ') || token.length === 0) return;
  if (!sameText(await sha256Hex(auth.slice('Bearer '.length)), run.bearerSha256)) return;
  // Authenticated: from here on the request is the operator's and always gets an answer.
  used = true;
  let names;
  try {
    names = (await request.json())?.names;
  } catch {
    names = undefined;
  }
  if (!validNames(names)) return new Response(null, { status: 400 });
  // No request starts after the window end, retries included, and no retry waits past it.
  const send = fetchImpl ?? ((url, init) => fetch(url, init));
  const bounded = (url, init) => (open() ? send(url, init) : Promise.reject(new Error('closed')));
  const wait = ms =>
    open() ? (sleep ?? (t => new Promise(r => setTimeout(r, t))))(ms) : Promise.resolve();
  const rows = {};
  for (const name of names) {
    let value;
    try {
      value = open() ? await readValue(env, name) : undefined;
    } catch {
      value = undefined;
    }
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
