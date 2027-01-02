import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  formatSandboxSessionKey,
  SANDBOX_GRANT_DENIALS,
  type SandboxGrantEndRequest,
  SandboxGrantResponseSchema,
  SandboxResourceIdSchema,
  SandboxSessionKeySchema,
  SandboxTokenResponseSchema,
  UTS_SANDBOX_GRANT_ISSUE_SCOPE,
  UTS_SANDBOX_GRANT_MAX_TTL_SECONDS,
  UTS_SANDBOX_GRANT_MIN_TTL_SECONDS,
  UTS_SANDBOX_GRANT_PATH,
  UTS_SANDBOX_TOKEN_MINT_SCOPE,
  UTS_SANDBOX_TOKEN_PATH,
} from '@kilocode/uts-contracts';
import type {
  RuntimeAuthorization,
  RuntimeTokenDestination,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import { z } from 'zod';
import {
  localCredentialIssuer,
  requestUtsLocalCredential,
  type UtsLocalCredentialsEnv,
} from './uts-local-credentials.js';

/**
 * The Cloud Agent side of the sandbox grant (contract C5). The Session DO records one UTS grant
 * when an allocation admits its runtime handle, and the broker mints each destination's token from
 * that grant instead of from the backing session token. A destination without a sandbox scope
 * keeps its existing token.
 */
export type SandboxGrantEnv = UtsLocalCredentialsEnv;

export const UTS_SANDBOX_GRANT_KEY = 'uts_sandbox_grant';

/** The one destination UTS approves for a sandbox broker today. */
const DESTINATION_SCOPES: Partial<Record<RuntimeTokenDestination, string>> = {
  'kilo-gateway': 'kilo-gateway:inference',
};
const GRANT_SCOPES = [...new Set(Object.values(DESTINATION_SCOPES))].sort();

const RETRY_MS = 60_000;
const MAX_RETRY_MS = 60 * 60_000;

function retryDelayMs(failures: number): number {
  const exponent = Math.min(Math.max(failures - 1, 0), 30);
  return Math.min(RETRY_MS * 2 ** exponent, MAX_RETRY_MS);
}

/**
 * One grant this session reserved. The key, account and binding are stored before UTS is asked,
 * so an issue whose answer is lost is asked again under the same key, and its end retires the key
 * at UTS whether or not a grant was ever written. `grantId` and `expiresAt` (the expiry UTS
 * persisted, in milliseconds) are null until UTS answers.
 */
const BindingSchema = z.strictObject({
  sessionKey: SandboxSessionKeySchema,
  sub: z.string().min(1),
  org: z.string().min(1).nullable(),
  authorizationId: SandboxResourceIdSchema,
  allocationId: SandboxResourceIdSchema,
  /** The route attempt the key was reserved for; a Stop of that attempt retires it. */
  attemptId: z.string().min(1),
  grantId: z.uuid().nullable(),
  expiresAt: z.number().int().positive().nullable(),
});
type Binding = z.infer<typeof BindingSchema>;

/**
 * The whole C5 state of a session in one storage value: the current route attempt (the only one
 * that may admit), the reserved grant and the ends still owed. A Stop rewrites it together with
 * the session's stop epoch in one write, so no replay finds one without the other.
 */
const StateSchema = z.strictObject({
  generation: z.number().int().nonnegative(),
  /** The session's current route attempt, the only one that may admit; null after its Stop. */
  attempt: z.string().min(1).nullable(),
  current: BindingSchema.nullable(),
  retiring: z.array(BindingSchema),
  retryAt: z.number().int().positive().nullable(),
  /** Consecutive retirement passes that made no progress; absent on older records. */
  retryFailures: z.number().int().nonnegative().optional(),
});
type State = z.infer<typeof StateSchema>;

type Storage = {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
};

const EMPTY: State = { generation: 0, attempt: null, current: null, retiring: [], retryAt: null };

async function readState(storage: Storage): Promise<State> {
  const parsed = StateSchema.safeParse(await storage.get<unknown>(UTS_SANDBOX_GRANT_KEY));
  return parsed.success ? parsed.data : EMPTY;
}

export const SANDBOX_TOKEN_CACHE_MAX_ENTRIES = 16;
export const SANDBOX_TOKEN_RENEW_BEFORE_MS = 60_000;
export const RETIRE_CONCURRENCY = 4;

type CachedSandboxToken = {
  token: string;
  grantId: string;
  authorizationId: string;
  allocationId: string;
  scope: string;
  renewAt: number;
};

type SandboxTokenCache = {
  generation: number;
  entries: Map<string, CachedSandboxToken>;
};

/**
 * Minted tokens live only in memory per Durable Object storage instance. A WeakMap keeps the
 * cache scoped to the storage that owns the grant, never persisting a token to Durable Object
 * storage. Invalidation bumps `generation` so a mint that was already in flight cannot repopulate
 * a stale token after a denial, grant replacement, or stop.
 */
const sandboxTokenCaches = new WeakMap<Storage, SandboxTokenCache>();

function tokenCache(storage: Storage): SandboxTokenCache {
  let cache = sandboxTokenCaches.get(storage);
  if (cache === undefined) {
    cache = { generation: 0, entries: new Map() };
    sandboxTokenCaches.set(storage, cache);
  }
  return cache;
}

function invalidateCachedTokens(storage: Storage): void {
  const cache = tokenCache(storage);
  cache.generation += 1;
  cache.entries.clear();
}

function cacheToken(storage: Storage, key: string, entry: CachedSandboxToken): void {
  const cache = tokenCache(storage);
  cache.entries.delete(key);
  cache.entries.set(key, entry);
  while (cache.entries.size > SANDBOX_TOKEN_CACHE_MAX_ENTRIES) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) break;
    cache.entries.delete(oldest);
  }
}

const GRANT_DENIALS: ReadonlySet<string> = new Set(SANDBOX_GRANT_DENIALS);
function isGrantDenial(description: string | null): boolean {
  return description !== null && GRANT_DENIALS.has(description);
}

type IssueOutcome = { grantId: string; expiresAt: number } | 'refused' | 'unavailable';

/** Asks UTS for the grant of `binding`; a repeat of an issued binding answers the same grant. */
async function issue(
  env: SandboxGrantEnv,
  ctx: SecretsExecutionContext | undefined,
  binding: Binding,
  ttl: number
): Promise<IssueOutcome> {
  const answer = await requestUtsLocalCredential(
    env,
    UTS_SANDBOX_GRANT_PATH,
    UTS_SANDBOX_GRANT_ISSUE_SCOPE,
    {
      sub: binding.sub,
      session_id: binding.sessionKey,
      authorization_id: binding.authorizationId,
      allocation_id: binding.allocationId,
      ...(binding.org === null ? {} : { org: binding.org }),
      scopes: GRANT_SCOPES,
      ttl,
    },
    ctx
  );
  // Only a named grant refusal (inactive account, removed membership, or a key that is retired or
  // bound elsewhere) is final: no live grant has this key. Any other refusal is the caller's.
  if (answer.status === 'denied') {
    return answer.error === 'access_denied' && isGrantDenial(answer.description)
      ? 'refused'
      : 'unavailable';
  }
  if (answer.status !== 'ok') return 'unavailable';
  const issued = SandboxGrantResponseSchema.safeParse(answer.body);
  return issued.success
    ? { grantId: issued.data.grant_id, expiresAt: issued.data.expires_at * 1000 }
    : 'unavailable';
}

/**
 * Whether this deployment dispatches the C5 sandbox grant. Production stays off until STS grants
 * `uts:sandbox-grant.issue`/`uts:sandbox-token.mint` and UTS enables its grant routes.
 */
export function sandboxGrantSelected(env: SandboxGrantEnv): boolean {
  return localCredentialIssuer(env.SANDBOX_GRANT_ISSUER) === 'uts';
}

/** The sandbox scope of a destination when the grant serves it, else null. */
export function sandboxGrantScope(
  env: SandboxGrantEnv,
  destination: RuntimeTokenDestination | undefined
): string | null {
  if (!sandboxGrantSelected(env) || destination === undefined) return null;
  return DESTINATION_SCOPES[destination] ?? null;
}

/**
 * Records the grant for one allocation before its handle is issued. The caller runs it in the
 * session's serial queue, so a stop or delete sees every grant it reserved. A replay for the same
 * authorization and allocation keeps the recorded grant; a new allocation or authorization
 * supersedes it, and the superseded grant waits in `retiring` for its end. `refused` is terminal
 * for this allocation; `unavailable` is retryable. Either fails the handle. An admitted grant
 * answers its reserved key, which the runtime handle names so UTS finds the grant.
 */
export async function admitSandboxGrant(input: {
  env: SandboxGrantEnv;
  ctx?: SecretsExecutionContext;
  storage: Storage;
  sessionId: string;
  authorization: RuntimeAuthorization;
  allocationId: string;
  attemptId: string;
  now?: number;
}): Promise<{ sessionKey: string } | 'refused' | 'unavailable'> {
  const now = input.now ?? Date.now();
  const { authorization } = input;
  // The grant acts for the owner alone; a delegated actor has no sandbox grant.
  if (
    authorization.state !== 'active' ||
    authorization.userId !== authorization.authorizationUserId
  )
    return 'refused';
  const ttl = Math.min(
    UTS_SANDBOX_GRANT_MAX_TTL_SECONDS,
    Math.floor((Date.parse(authorization.delegationExpiresAt) - now) / 1000)
  );
  if (!(ttl >= UTS_SANDBOX_GRANT_MIN_TTL_SECONDS)) return 'refused';

  let state = await readState(input.storage);
  // Only the session's current route attempt admits.
  if (state.attempt !== input.attemptId) return 'unavailable';
  let binding = state.current;
  const same =
    binding !== null &&
    binding.attemptId === input.attemptId &&
    binding.authorizationId === authorization.id &&
    binding.allocationId === input.allocationId &&
    (binding.expiresAt === null || binding.expiresAt > now);
  if (same && binding !== null && binding.grantId !== null)
    return { sessionKey: binding.sessionKey };
  if (!same || binding === null) {
    // Reserve a fresh key, and keep any earlier grant for its end, before UTS is asked.
    const retiring = state.current === null ? state.retiring : [...state.retiring, state.current];
    binding = {
      sessionKey: formatSandboxSessionKey(input.sessionId, state.generation),
      sub: authorization.userId,
      org: authorization.organizationId ?? null,
      authorizationId: authorization.id,
      allocationId: input.allocationId,
      attemptId: input.attemptId,
      grantId: null,
      expiresAt: null,
    };
    invalidateCachedTokens(input.storage);
    state = {
      ...state,
      generation: state.generation + 1,
      current: binding,
      retiring,
      retryAt: retiring.length > 0 ? now : state.retryAt,
    };
    await input.storage.put(UTS_SANDBOX_GRANT_KEY, state);
  }

  const outcome = await issue(input.env, input.ctx, binding, ttl);
  if (outcome === 'unavailable') return 'unavailable';
  if (outcome === 'refused') {
    // The key serves no more, but only a confirmed end lets go of it.
    invalidateCachedTokens(input.storage);
    await input.storage.put(UTS_SANDBOX_GRANT_KEY, {
      ...state,
      current: null,
      retiring: [...state.retiring, binding],
      retryAt: now,
    });
    return 'refused';
  }
  await input.storage.put(UTS_SANDBOX_GRANT_KEY, {
    ...state,
    current: { ...binding, ...outcome },
  });
  return { sessionKey: binding.sessionKey };
}

/**
 * Mints the destination's token from the recorded grant. `null` denies with no fallback; a
 * transport failure throws so the caller answers a retryable error.
 */
export async function mintSandboxGrantToken(input: {
  env: SandboxGrantEnv;
  ctx?: SecretsExecutionContext;
  storage: Storage;
  scope: string;
  authorization: RuntimeAuthorization | null;
  allocationId: string | null;
  now?: number;
}): Promise<string | null> {
  const now = input.now ?? Date.now();
  const { authorization } = input;
  const held = (await readState(input.storage)).current;
  if (
    held === null ||
    held.grantId === null ||
    authorization === null ||
    authorization.state !== 'active' ||
    Date.parse(authorization.delegationExpiresAt) <= now ||
    held.authorizationId !== authorization.id ||
    held.allocationId !== input.allocationId ||
    held.expiresAt === null ||
    held.expiresAt <= now
  )
    return null;
  const grantId = held.grantId;
  const expiresAt = held.expiresAt;
  const delegationExpiresAt = Date.parse(authorization.delegationExpiresAt);
  const cache = tokenCache(input.storage);
  const cacheKey = `${grantId}:${input.scope}`;
  const cached = cache.entries.get(cacheKey);
  if (
    cached !== undefined &&
    cached.grantId === grantId &&
    cached.authorizationId === authorization.id &&
    cached.allocationId === input.allocationId &&
    cached.scope === input.scope
  ) {
    if (cached.renewAt > now) return cached.token;
    cache.entries.delete(cacheKey);
  }
  const generation = cache.generation;
  const answer = await requestUtsLocalCredential(
    input.env,
    UTS_SANDBOX_TOKEN_PATH,
    UTS_SANDBOX_TOKEN_MINT_SCOPE,
    { grant_id: grantId, scope: input.scope },
    input.ctx
  );
  if (answer.status === 'denied') {
    invalidateCachedTokens(input.storage);
    return null;
  }
  if (answer.status !== 'ok') throw new Error('Sandbox grant mint unavailable');
  const minted = SandboxTokenResponseSchema.safeParse(answer.body);
  if (!minted.success || minted.data.scope !== input.scope) {
    invalidateCachedTokens(input.storage);
    return null;
  }
  const renewAt =
    Math.min(now + minted.data.expires_in * 1000, expiresAt, delegationExpiresAt) -
    SANDBOX_TOKEN_RENEW_BEFORE_MS;
  if (generation === cache.generation && renewAt > now) {
    cacheToken(input.storage, cacheKey, {
      token: minted.data.access_token,
      grantId,
      authorizationId: authorization.id,
      allocationId: input.allocationId,
      scope: input.scope,
      renewAt,
    });
  }
  return minted.data.access_token;
}

/**
 * Ends superseded grants, and with `all` the current one too. Each end is idempotent and stays
 * recorded until UTS confirms it with 204; the answer is the next retry time, or null when none remain.
 */
export async function retireSandboxGrants(input: {
  env: SandboxGrantEnv;
  ctx?: SecretsExecutionContext;
  storage: Storage;
  all: boolean;
  now?: number;
  budgetMs?: number;
}): Promise<number | null> {
  const now = input.now ?? Date.now();
  let state = await readState(input.storage);
  if (input.all && state.current !== null) {
    invalidateCachedTokens(input.storage);
    state = { ...state, current: null, retiring: [...state.retiring, state.current], retryAt: now };
    await input.storage.put(UTS_SANDBOX_GRANT_KEY, state);
  }
  if (state.retiring.length === 0) {
    if (state.retryAt !== null || (state.retryFailures ?? 0) !== 0) {
      await input.storage.put(UTS_SANDBOX_GRANT_KEY, {
        ...state,
        retryAt: null,
        retryFailures: 0,
      });
    }
    return null;
  }
  const queued = state.retiring;
  const budget = new AbortController();
  const budgetMs = input.budgetMs ?? 5_000;
  const timer = budgetMs > 0 ? setTimeout(() => budget.abort(), budgetMs) : undefined;
  if (budgetMs <= 0) budget.abort();
  const left: Binding[] = [];
  let progress = false;
  let retryAfterMs: number | undefined;
  const boundedRetryAfterMs = () =>
    retryAfterMs !== undefined && Number.isFinite(retryAfterMs)
      ? Math.ceil(Math.min(Math.max(retryAfterMs, 0), MAX_RETRY_MS))
      : 0;
  const scheduledRetryAt = (delayMs: number) => now + Math.max(delayMs, boundedRetryAfterMs());
  const persist = async (value: State) => {
    await input.storage.put(UTS_SANDBOX_GRANT_KEY, value);
    state = value;
  };
  const sameEnds = (a: readonly Binding[], b: readonly Binding[]) =>
    a.length === b.length && a.every((binding, index) => binding === b[index]);
  try {
    let index = 0;
    while (index < queued.length) {
      if (budget.signal.aborted) {
        left.push(...queued.slice(index));
        break;
      }
      const batch = queued.slice(index, index + RETIRE_CONCURRENCY);
      index += batch.length;
      // The end names the reserved key and binding, so it also retires a key whose issue answer was
      // lost or never written: UTS refuses any later issue for it.
      const outcomes = await Promise.allSettled(
        batch.map(binding =>
          requestUtsLocalCredential(
            input.env,
            UTS_SANDBOX_GRANT_PATH,
            UTS_SANDBOX_GRANT_ISSUE_SCOPE,
            {
              session_id: binding.sessionKey,
              authorization_id: binding.authorizationId,
              allocation_id: binding.allocationId,
            } satisfies SandboxGrantEndRequest,
            input.ctx,
            'DELETE',
            { signal: budget.signal }
          )
        )
      );
      const failed: Binding[] = [];
      const rejections: unknown[] = [];
      let batchProgress = false;
      let batchUnavailable = false;
      for (let position = 0; position < batch.length; position++) {
        const binding = batch[position];
        const outcome = outcomes[position];
        if (outcome.status === 'rejected') {
          failed.push(binding);
          rejections.push(outcome.reason);
          continue;
        }
        const answer = outcome.value;
        if (answer.status === 'ok') {
          // Only 204 confirms the key is retired. Every refusal, the caller's or the issuer's,
          // keeps the end queued for a retry.
          batchProgress = true;
          progress = true;
          continue;
        }
        if (answer.retryAfterMs !== undefined) {
          retryAfterMs =
            retryAfterMs === undefined
              ? answer.retryAfterMs
              : Math.max(retryAfterMs, answer.retryAfterMs);
        }
        failed.push(binding);
        if (answer.status === 'unavailable') batchUnavailable = true;
      }
      left.push(...failed);
      if (batchUnavailable || rejections.length > 0) left.push(...queued.slice(index));

      if (rejections.length > 0) {
        // A rejected binding in a batch where another end was confirmed must persist the confirmed
        // progress before propagating the failure, so a replay never re-ends it.
        if (batchProgress) {
          await persist({
            ...state,
            retiring: left,
            retryAt: left.length === 0 ? null : scheduledRetryAt(RETRY_MS),
            retryFailures: 0,
          });
        }
        throw rejections[0];
      }
      // An unavailable upstream cannot answer the rest of the backlog either: stop dispatching
      // further batches, keep every unconfirmed end, and schedule the retry once at the end.
      if (batchUnavailable) break;
      if (batchProgress) {
        const remaining = [...left, ...queued.slice(index)];
        if (remaining.length === 0) {
          await persist({ ...state, retiring: [], retryAt: null, retryFailures: 0 });
          return null;
        }
        const checkpoint: State = {
          ...state,
          retiring: remaining,
          retryAt: scheduledRetryAt(RETRY_MS),
          retryFailures: 0,
        };
        await persist(checkpoint);
        if (index >= queued.length) return checkpoint.retryAt;
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const failures = progress ? 0 : (state.retryFailures ?? 0) + 1;
  const backoffMs = progress ? RETRY_MS : retryDelayMs(failures);
  const retryAt = scheduledRetryAt(backoffMs);
  const finalState: State = {
    ...state,
    retiring: left,
    retryAt,
    retryFailures: failures,
  };
  const alreadyPersisted =
    state.retryAt === retryAt &&
    (state.retryFailures ?? 0) === failures &&
    sameEnds(state.retiring, left);
  if (!alreadyPersisted) await input.storage.put(UTS_SANDBOX_GRANT_KEY, finalState);
  return retryAt;
}

/** When the alarm must retry pending ends, or null. */
export async function sandboxGrantRetryAt(storage: Storage): Promise<number | null> {
  return (await readState(storage)).retryAt;
}

/**
 * The grant-state update for making `attemptId` the session's current route attempt, or clearing
 * it when null. Returns null when the stored attempt already matches, so callers can omit the
 * write and still record the route view alone.
 */
export async function sandboxStateForAttempt(
  storage: Storage,
  attemptId: string | null
): Promise<{ key: string; value: State } | null> {
  const state = await readState(storage);
  if (state.attempt === attemptId) return null;
  return { key: UTS_SANDBOX_GRANT_KEY, value: { ...state, attempt: attemptId } };
}

/** Makes `attemptId` the session's current route attempt; a new attempt replaces the last. */
export async function recordSandboxAttempt(storage: Storage, attemptId: string): Promise<void> {
  const update = await sandboxStateForAttempt(storage, attemptId);
  if (update !== null) await storage.put(update.key, update.value);
}

/**
 * The C5 state after a Stop, for the caller to write in the same storage write as its stop epoch,
 * or null when nothing changes. A Stop that names its attempt closes that attempt if it is
 * current and moves the grant reserved for it into the ends still owed; any other attempt and its
 * grant, such as a newer one on the same allocation, stay live. A Stop that names none fails
 * closed: it closes the current attempt and ends every stored grant, whatever its attempt.
 * A Stop the session learns of late, from a Sandbox status that names `survivingAttemptId` as its
 * current route, did not stop that attempt: it stays current with its grant, and only the other
 * attempts close and end.
 */
export async function sandboxStateAfterStop(
  storage: Storage,
  namedAttemptId: string | undefined,
  now: number,
  survivingAttemptId?: string
): Promise<{ key: string; value: State } | null> {
  const state = await readState(storage);
  let closes: boolean;
  let retires: boolean;
  if (survivingAttemptId !== undefined) {
    closes = state.attempt !== null && state.attempt !== survivingAttemptId;
    retires = state.current !== null && state.current.attemptId !== survivingAttemptId;
  } else if (namedAttemptId === undefined) {
    // Unnamed: fail closed. The current attempt closes and every stored grant becomes an owed end.
    closes = state.attempt !== null;
    retires = state.current !== null;
  } else {
    closes = state.attempt === namedAttemptId;
    retires = state.current?.attemptId === namedAttemptId;
  }
  if (!closes && !retires) return null;
  if (retires) invalidateCachedTokens(storage);
  return {
    key: UTS_SANDBOX_GRANT_KEY,
    value: {
      ...state,
      attempt: closes ? null : state.attempt,
      current: retires ? null : state.current,
      retiring:
        retires && state.current !== null ? [...state.retiring, state.current] : state.retiring,
      retryAt: retires ? now : state.retryAt,
    },
  };
}
