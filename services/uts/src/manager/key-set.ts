import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { withRpcResult } from '@kilocode/uts-contracts';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import {
  UTS_MANAGER_AUTH_DO_CLASS,
  doRpcAuthParam,
  managerAuthRpcIdentity,
  mintDoRpcAuth,
} from '../dos/rpc-auth';
import { getManagerAuthStub } from '../dos/stubs';
import type {
  ManagerJwks,
  ManagerJwksResult,
  ManagerLoginJwtResult,
} from '../dos/UtsManagerAuthDO';
import type { Env, UtsConfig } from '../env';
import { jsonResponse } from '../responses';
import { ManagerClient } from './client';
import { managerConfig } from './config';

/** An isolate keeps a non-empty key set this long; the manager reads it once per login. */
const JWKS_CACHE_MS = 60_000;

/**
 * An isolate keeps an empty set or a failed read this long, so a client that polls the public route
 * reaches the single key object at most once per window.
 */
const MISS_CACHE_MS = 5_000;

/** Seconds a manager waits before it asks again while the key object does not answer. */
const UNAVAILABLE_RETRY_AFTER_SECONDS = 30;

/** How long a JWKS read waits for the manager auth object before caching a failure. */
export const MANAGER_AUTH_JWKS_DEADLINE_MS = 1_500;

/** How long a login JWT signing call waits for the manager auth object before timing out. */
export const MANAGER_AUTH_SIGN_DEADLINE_MS = 5_000;

/** The isolate's last key-set read: the keys, an empty set before the first login, or a failure. */
type HeldKeySet = { environment: string; expiresAt: number } & (
  | { kind: 'keys'; jwks: ManagerJwks }
  | { kind: 'empty' }
  | { kind: 'failed' }
);

let held: HeldKeySet | null = null;

/** Counts the login JWTs this isolate signed; a key-set read that overlaps one is not kept. */
let signedLogins = 0;

/**
 * The isolate's key-set read in flight per environment, as plain data: a concurrent miss polls
 * `held` for a short while instead of asking the key object too. It never awaits another request's
 * promise, which workerd may cancel with that request.
 */
const reading = new Map<string, { startedAt: number }>();

/** How long a miss waits for another request's read before it reads the key object itself. */
const JOIN_DEADLINE_MS = 2_000;

/** How often a waiting miss looks at `held` again. */
const JOIN_POLL_MS = 10;

/** Drops the isolate's key-set read; tests only. */
export function resetManagerKeySet(): void {
  held = null;
  reading.clear();
}

/** Copies a workerd RPC result into plain data, then releases the result's disposer. */
async function plain<Result extends object>(
  call: () => Promise<Result>,
  copy: (result: Result) => Result
): Promise<Result> {
  const result = await call();
  return withRpcResult(result, () => copy(result));
}

function unavailable(): Response {
  return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
    'Retry-After': String(UNAVAILABLE_RETRY_AFTER_SECONDS),
  });
}

/** The isolate's answer for `held`. */
function heldResponse(entry: HeldKeySet): Response {
  switch (entry.kind) {
    case 'keys':
      return jsonResponse(entry.jwks, 200, { 'Cache-Control': 'public, max-age=60' });
    case 'empty':
      return jsonResponse({ keys: [] }, 200);
    case 'failed':
      return unavailable();
  }
}

/**
 * `GET /manager-auth/.well-known/jwks.json`: the public half of the manager login key (design
 * 4.2). A `HEAD` reads the same answer, and the route sends only its status and headers (RFC
 * 9110 section 9.3.2). Before the first login creates the key the set is empty; a key object that
 * fails or refuses its name answers 503, never 500. The isolate keeps a non-empty set for a minute
 * and an empty set or a failure for a few seconds; a login JWT signed in this isolate drops the
 * empty set, so the key that login created is served at once.
 */
export async function managerKeySet(
  env: Env,
  config: UtsConfig,
  ctx?: SecretsExecutionContext
): Promise<Response> {
  const environment = config.environment;
  const fresh = () =>
    held !== null && held.environment === environment && held.expiresAt > Date.now() ? held : null;
  // A miss waits on whichever read is in flight, also one another waiter started after an earlier
  // read ended without a fresh set, until its own deadline; only then does it read itself.
  const deadline = Date.now() + JOIN_DEADLINE_MS;
  for (;;) {
    const cached = fresh();
    if (cached !== null) return heldResponse(cached);
    const other = reading.get(environment);
    if (
      other === undefined ||
      Date.now() - other.startedAt >= JOIN_DEADLINE_MS ||
      Date.now() >= deadline
    ) {
      break;
    }
    await scheduler.wait(JOIN_POLL_MS);
  }
  const slot = { startedAt: Date.now() };
  reading.set(environment, slot);
  try {
    return heldResponse(await readKeySet(env, config, ctx));
  } finally {
    if (reading.get(environment) === slot) reading.delete(environment);
  }
}

/** One read of the key object, kept in `held` unless a login signed while it was in flight. */
async function readKeySet(
  env: Env,
  config: UtsConfig,
  ctx?: SecretsExecutionContext
): Promise<HeldKeySet> {
  const loginsBefore = signedLogins;
  const deadlineAt = Date.now() + MANAGER_AUTH_JWKS_DEADLINE_MS;
  const retry = stubRetryForDeadline(deadlineAt);
  let result: ManagerJwksResult | { status: 'failed' };
  try {
    const auth = doRpcAuthParam(
      await mintDoRpcAuth(env, config, ctx, {
        class: UTS_MANAGER_AUTH_DO_CLASS,
        method: 'jwks',
        object: managerAuthRpcIdentity(config),
      })
    );
    if (auth === 'unavailable') throw new Error('do rpc mint unavailable');
    result = await withCallScope({ deadlineAt }, () =>
      plain<ManagerJwksResult>(
        () => getManagerAuthStub(env, config, { retry }).jwks(auth),
        answer =>
          answer.status === 'ok'
            ? { status: 'ok', jwks: { keys: answer.jwks.keys.map(key => ({ ...key })) } }
            : answer.status === 'unavailable'
              ? { status: 'unavailable' }
              : answer.status === 'refused'
                ? { status: 'refused', reason: answer.reason }
                : { status: 'misconfigured', reason: answer.reason }
      )
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'uts.manager_auth.jwks_failed',
        error: error instanceof Error ? error.name : 'unknown',
        message: 'manager key object did not answer',
      })
    );
    result = { status: 'failed' };
  }
  if (result.status === 'misconfigured' || result.status === 'refused') {
    console.error(
      JSON.stringify({ event: 'uts.manager_auth.misconfigured', reason: result.reason })
    );
  }
  const environment = config.environment;
  const settledAt = Date.now();
  const entry: HeldKeySet =
    result.status !== 'ok'
      ? { environment, expiresAt: settledAt + MISS_CACHE_MS, kind: 'failed' }
      : result.jwks.keys.length === 0
        ? { environment, expiresAt: settledAt + MISS_CACHE_MS, kind: 'empty' }
        : { environment, expiresAt: settledAt + JWKS_CACHE_MS, kind: 'keys', jwks: result.jwks };
  // A login signed while this read was in flight may have created the key after the object
  // answered, so an older answer must not replace what that login cleared.
  if (signedLogins === loginsBefore) held = entry;
  return entry;
}

/**
 * One login JWT from the key object, which creates the key on its first call. A signed JWT drops
 * an empty set or a failure this isolate holds, so the manager's key-set read for this login asks
 * the object again and sees the new key.
 */
export async function signManagerLoginJwt(
  env: Env,
  config: UtsConfig,
  ctx?: SecretsExecutionContext
): Promise<ManagerLoginJwtResult> {
  const deadlineAt = Date.now() + MANAGER_AUTH_SIGN_DEADLINE_MS;
  const retry = stubRetryForDeadline(deadlineAt);
  const auth = doRpcAuthParam(
    await mintDoRpcAuth(env, config, ctx, {
      class: UTS_MANAGER_AUTH_DO_CLASS,
      method: 'signLoginJwt',
      object: managerAuthRpcIdentity(config),
    })
  );
  if (auth === 'unavailable') return { status: 'unavailable' };
  // Each call creates a fresh JWT and jti, so only the runtime's pre-delivery retries are safe.
  const signed = await withCallScope({ deadlineAt }, () =>
    plain<ManagerLoginJwtResult>(
      () => getManagerAuthStub(env, config, { retry }).signLoginJwt(auth),
      answer => ({ ...answer })
    )
  );
  if (signed.status === 'signed') {
    signedLogins += 1;
    if (held?.kind !== 'keys') held = null;
    // A read already in flight may predate the key this login created: the next miss asks again.
    reading.clear();
  }
  return signed;
}

/** The rotation job's manager client, or null in a development run without a stand-in manager. */
export function rotationManager(
  env: Env,
  config: UtsConfig,
  ctx?: SecretsExecutionContext
): ManagerClient | null {
  const manager = managerConfig(config);
  if (manager === null) return null;
  return new ManagerClient(manager, () => signManagerLoginJwt(env, config, ctx));
}
