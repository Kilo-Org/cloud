import { stsBrokerProof, type StsBrokerEnv } from './secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE } from '@kilocode/sts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import {
  createSessionSyncInternalClient,
  type SessionSyncInternalClient,
  type SessionSyncInternalResult,
} from '@kilocode/worker-utils/session-sync-internal-client';
import type {
  HostedPrecreateRequest,
  HostedPrecreateResponse,
  SessionSyncPrincipal,
} from '@kilocode/worker-utils/session-sync-internal-contract';
import { readStsToken, type StsBinding } from '@kilocode/worker-utils/sts-sender';
import { logger } from './logger.js';

/**
 * Cloud Agent Next's client of Session Sync's hosted lifecycle routes: precreate, producer-lease
 * advance and summary metadata. The service binding ignores the URL host, so the origin only gives
 * the client a base for the route paths.
 */
const SESSION_SYNC_ORIGIN = 'https://session-sync';

export type HostedLifecycleEnv = StsBrokerEnv & {
  SESSION_SYNC?: Fetcher;
  /** The STS broker's token mint; a deployment without STS skips the dual write. */
  STS?: Pick<StsBinding, 'mintTokens'>;
};

export type HostedSessionIdentity = {
  /** The Kilo session (`ses_*`), which is Session Sync's session id. */
  kiloSessionId: string;
  /** The Cloud Agent session (`workspace_*`). */
  cloudAgentSessionId: string;
  userId: string;
  organizationId: string | null;
};

export function hostedPrincipal(
  userId: string,
  organizationId: string | null
): SessionSyncPrincipal {
  return {
    userID: userId,
    tenant: organizationId
      ? { type: 'organization', id: organizationId }
      : { type: 'user', id: userId },
  };
}

/**
 * The persisted transition id for one verified runtime incarnation. It is a deterministic function
 * of `(allocationId, wrapperInstanceId)`, so a retried or duplicated advance returns the committed
 * epoch instead of advancing a second time, while a same-allocation wrapper restart names a new
 * transition and fences the old wrapper.
 */
export async function hostedLeaseTransitionId(
  allocationID: string,
  wrapperInstanceID: string
): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`session-sync-hosted-lease:v1:${allocationID}:${wrapperInstanceID}`)
  );
  const bytes = new Uint8Array(digest).subarray(0, 16);
  // Name the UUID version/variant so the value is a valid UUID as well as deterministic.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type LifecycleOperation = 'precreate' | 'advance_lease' | 'metadata';

/** One structured line per refusal or unavailable dependency: operation and stable code only. */
function logFailure(operation: LifecycleOperation, code: string, identity?: HostedSessionIdentity) {
  logger
    .withFields({
      logTag: 'session_sync_hosted_lifecycle',
      operation,
      code,
      ...(identity === undefined ? {} : { sessionId: identity.cloudAgentSessionId }),
    })
    .warn('Session Sync hosted lifecycle write failed');
}

function failureCode(failure: Extract<SessionSyncInternalResult<unknown>, { ok: false }>): string {
  return failure.status === null ? failure.code : `${failure.status}:${failure.code}`;
}

/**
 * The typed client for one call. `unconfigured` means the deployment binds no Session Sync or
 * STS, so the caller keeps its ingest-only behavior. `failed` means the bindings exist and the
 * token could not be minted: a transient dependency failure a recovery path must retry, never a
 * reason to forget its pending work.
 */
type LifecycleClientResolution =
  | { kind: 'client'; client: SessionSyncInternalClient }
  | { kind: 'unconfigured' }
  | { kind: 'failed'; code: string };

type LifecycleBudget = {
  /** One shared absolute deadline for every sequential STS and Session Sync sub-call. */
  deadlineAt?: number;
  /** Caller cancellation, forwarded to STS and every Session Sync request. */
  signal?: AbortSignal;
};

const DEFAULT_HOSTED_LEASE_ADVANCE_TIMEOUT_MS = 15_000;

function budgetTimeoutMs(budget: LifecycleBudget | undefined): number | undefined {
  if (budget?.deadlineAt === undefined) return undefined;
  return budget.deadlineAt - Date.now();
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

async function lifecycleClient(
  env: HostedLifecycleEnv,
  operation: LifecycleOperation,
  ctx: SecretsExecutionContext | undefined,
  identity: HostedSessionIdentity,
  budget?: LifecycleBudget
): Promise<LifecycleClientResolution> {
  const binding = env.SESSION_SYNC;
  if (binding === undefined || env.STS === undefined) {
    logFailure(operation, 'binding_missing', identity);
    return { kind: 'unconfigured' };
  }
  const signal = budget?.signal;
  if (signalAborted(signal)) return { kind: 'failed', code: 'timeout' };
  const beforeSts = budgetTimeoutMs(budget);
  if (beforeSts !== undefined && beforeSts <= 0) return { kind: 'failed', code: 'timeout' };
  const read = await readStsToken(
    env.STS,
    {
      audience: STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE.audience,
      scope: STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE.scope,
    },
    ctx,
    {
      brokerProof: stsBrokerProof(env),
      ...(signal === undefined ? {} : { signal }),
    }
  );
  if (read.kind !== 'token') {
    if (signalAborted(signal)) return { kind: 'failed', code: 'timeout' };
    logFailure(operation, read.reason, identity);
    return { kind: 'failed', code: read.reason };
  }
  if (signalAborted(signal)) return { kind: 'failed', code: 'timeout' };
  const timeoutMs = budgetTimeoutMs(budget);
  if (timeoutMs !== undefined && timeoutMs <= 0) return { kind: 'failed', code: 'timeout' };
  return {
    kind: 'client',
    client: createSessionSyncInternalClient({
      origin: SESSION_SYNC_ORIGIN,
      token: read.token,
      fetch: (input, init) => binding.fetch(input, init),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(signal === undefined ? {} : { signal }),
    }),
  };
}

/**
 * Session Sync's tenant admission budget refusal. It is a decision, not a dependency failure: the
 * same call cannot succeed until capacity is released, so this session stops attempting to host.
 */
export const HOSTED_STORAGE_LIMIT_CODE = 'tenant_budget_exceeded';

/**
 * Precreates the hosted session before any sandbox exists. A create never adopts an existing row;
 * a retry of the same create replays as a no-op. A failure is recorded and never fails the Cloud
 * Agent create: the PostgreSQL ownership row remains the authority, and the backfill reconciles a
 * session whose precreate did not reach Session Sync.
 *
 * `not_hosted`, `session_deleted` and `hosted_storage_limit` are terminal: the identity cannot be
 * hosted by retrying, so the caller stops its recovery instead of minting another token forever.
 * `hosted_storage_limit` keeps the session's one clear reason: its tenant's admission budget is
 * exhausted.
 */
export type HostedPrecreateResult =
  | 'created'
  | 'already_hosted'
  | 'session_deleted'
  | 'not_hosted'
  | 'hosted_storage_limit'
  | 'unconfigured'
  | 'failed';

export async function precreateHostedSession(
  env: HostedLifecycleEnv,
  ctx: SecretsExecutionContext | undefined,
  input: HostedSessionIdentity & { createdOnPlatform?: string | null; title?: string }
): Promise<HostedPrecreateResult> {
  const sync = await lifecycleClient(env, 'precreate', ctx, input);
  if (sync.kind === 'unconfigured') return 'unconfigured';
  if (sync.kind === 'failed') return 'failed';
  const request: HostedPrecreateRequest = {
    version: 1,
    principal: hostedPrincipal(input.userId, input.organizationId),
    cloudAgentSessionId: input.cloudAgentSessionId,
    ...(input.createdOnPlatform ? { createdOnPlatform: input.createdOnPlatform } : {}),
    ...(input.title ? { title: input.title } : {}),
  };
  const result = await sync.client.precreateHostedSession(input.kiloSessionId, request);
  if (result.ok) return result.value.created ? 'created' : 'already_hosted';
  // The tenant's admission budget is exhausted. A retry re-runs the same refusal, so the caller
  // records the reason once and stops, and logs its own identifier-free warning for this code.
  if (result.code === HOSTED_STORAGE_LIMIT_CODE) return 'hosted_storage_limit';
  logFailure('precreate', failureCode(result), input);
  // The tombstone proves that no hosted row exists, so retrying it forever cannot help.
  if (result.code === 'session_deleted') return 'session_deleted';
  // A local row, another hosted binding or another creator is permanent too: end the recovery.
  if (NOT_HOSTED_CODES.has(result.code)) return 'not_hosted';
  return 'failed';
}

/**
 * Reads an existing hosted row's committed binding, so a lost local state can recover the epoch
 * instead of fencing every later write. It names its own Cloud Agent session, so Session Sync
 * answers an already hosted identity as a no-op and changes nothing.
 */
type BindingRead =
  | { kind: 'bound'; value: HostedPrecreateResponse }
  | { kind: 'not_hosted'; code: string }
  | { kind: 'refused'; code: string }
  | { kind: 'unavailable'; code: string };

async function readHostedBinding(
  env: HostedLifecycleEnv,
  ctx: SecretsExecutionContext | undefined,
  input: HostedSessionIdentity,
  budget?: LifecycleBudget
): Promise<BindingRead> {
  const sync = await lifecycleClient(env, 'precreate', ctx, input, budget);
  if (sync.kind !== 'client') {
    return {
      kind: 'unavailable',
      code: sync.kind === 'unconfigured' ? 'binding_missing' : sync.code,
    };
  }
  const result = await sync.client.precreateHostedSession(input.kiloSessionId, {
    version: 1,
    principal: hostedPrincipal(input.userId, input.organizationId),
    cloudAgentSessionId: input.cloudAgentSessionId,
  });
  if (result.ok) return { kind: 'bound', value: result.value };
  const code = failureCode(result);
  // A local (pre-cutover) row, a tombstone, or another hosted binding is not a transient fault.
  if (NOT_HOSTED_CODES.has(result.code)) return { kind: 'not_hosted', code };
  // The tenant's admission budget is a decision: another read answers the same refusal.
  if (result.code === HOSTED_STORAGE_LIMIT_CODE)
    return { kind: 'refused', code: HOSTED_STORAGE_LIMIT_CODE };
  logFailure('precreate', code, input);
  return { kind: 'unavailable', code };
}

/** Service refusals that mean the session is not a writable hosted session, not that it is down. */
const NOT_HOSTED_CODES: ReadonlySet<string> = new Set([
  'session_type_conflict',
  'source_conflict',
  'creator_mismatch',
  'session_deleted',
]);

export type LeaseAdvanceOutcome =
  | { ok: true; producerEpoch: number }
  | { ok: false; kind: 'not_hosted' | 'refused' | 'unavailable'; code: string };

const BUDGET_EXPIRED = Symbol('hosted-lifecycle-budget-expired');

/**
 * Waits for one sub-call unless the shared deadline signal aborts first. The underlying call keeps
 * the same signal, so a real fetch cancels its request and body read independently.
 */
function withinBudget<T>(
  work: Promise<T>,
  signal: AbortSignal
): Promise<T | typeof BUDGET_EXPIRED> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.resolve(BUDGET_EXPIRED);
  }
  return new Promise<T | typeof BUDGET_EXPIRED>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      void work.catch(() => undefined);
      resolve(BUDGET_EXPIRED);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(
      value => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/**
 * Binds the verified `(allocationId, wrapperInstanceId)` incarnation to its committed producer
 * epoch. Only the Sandbox DO, which orders incarnations, calls this. The transition is named by
 * both ids, so a replay of the same incarnation returns the committed epoch instead of advancing
 * it again, while a same-allocation wrapper restart produces a different transition and fences the
 * old wrapper's already-admitted writes.
 *
 * `expectedEpoch` is the last epoch this session persisted. When it is absent or stale, the
 * committed binding is read from Session Sync first, so a lost local state recovers instead of
 * fencing the session forever.
 *
 * A `refused` outcome is Session Sync's terminal tenant admission decision: the session has no row,
 * and no later call can create one until capacity is released, so the caller records the reason and
 * stops instead of retrying.
 *
 * `recoverMissing: false` turns the call into a probe for a row a backfill created: the first
 * committed epoch is 0, and a missing row is reported instead of being created. A refused session
 * uses it so later uploads can bind a confirmed hosted row without re-running the refused precreate.
 *
 * `timeoutMs` is a single deadline shared by every sequential STS and Session Sync sub-call;
 * `signal` cancels the in-flight work and releases its timers. Both are optional for existing
 * callers.
 */
export async function advanceHostedLease(
  env: HostedLifecycleEnv,
  ctx: SecretsExecutionContext | undefined,
  input: HostedSessionIdentity & {
    allocationID: string;
    wrapperInstanceID: string;
    expectedEpoch: number | null;
    transitionId: string;
    recoverMissing?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }
): Promise<LeaseAdvanceOutcome> {
  const requestedTimeoutMs = input.timeoutMs;
  const timeoutMs =
    requestedTimeoutMs === undefined || !Number.isFinite(requestedTimeoutMs)
      ? DEFAULT_HOSTED_LEASE_ADVANCE_TIMEOUT_MS
      : Math.max(0, requestedTimeoutMs);
  const timeoutOutcome = (): LeaseAdvanceOutcome => ({
    ok: false,
    kind: 'unavailable',
    code: 'timeout',
  });
  if (timeoutMs <= 0 || input.signal?.aborted === true) return timeoutOutcome();

  return await withTimeoutSignal(
    timeoutMs,
    async signal => {
      const deadlineAt = Date.now() + timeoutMs;
      const budget: LifecycleBudget = { deadlineAt, signal };
      const expired = (): boolean => signal.aborted || Date.now() >= deadlineAt;
      const withBudget = async <T>(work: (currentBudget: LifecycleBudget) => Promise<T>) => {
        if (expired()) return BUDGET_EXPIRED;
        return await withinBudget(work(budget), signal);
      };

      const sync = await withBudget(currentBudget =>
        lifecycleClient(env, 'advance_lease', ctx, input, currentBudget)
      );
      if (sync === BUDGET_EXPIRED) return timeoutOutcome();
      if (sync.kind !== 'client') {
        return {
          ok: false,
          kind: 'unavailable',
          code: sync.kind === 'unconfigured' ? 'binding_missing' : sync.code,
        };
      }
      const advance = async (expectedEpoch: number) => {
        if (expired()) return BUDGET_EXPIRED;
        const result = await withinBudget(
          sync.client.advanceProducerLease(input.kiloSessionId, {
            version: 1,
            principal: hostedPrincipal(input.userId, input.organizationId),
            expectedEpoch,
            transitionId: input.transitionId,
            nextAllocationID: input.allocationID,
          }),
          signal
        );
        if (result === BUDGET_EXPIRED) return BUDGET_EXPIRED;
        if (expired()) return BUDGET_EXPIRED;
        return result;
      };

      let expectedEpoch = input.expectedEpoch;
      if (expectedEpoch === null) {
        if (input.recoverMissing === false) {
          // A refused session only probes for a backfilled row. A present row either accepts this
          // incarnation's deterministic transition at epoch 0 or reports its committed epoch as a
          // conflict, so no precreate is needed; a missing row is reported as not hosted.
          expectedEpoch = 0;
        } else {
          const read = await withBudget(currentBudget =>
            readHostedBinding(env, ctx, input, currentBudget)
          );
          if (read === BUDGET_EXPIRED) return timeoutOutcome();
          if (read.kind !== 'bound') return { ok: false, kind: read.kind, code: read.code };
          expectedEpoch = read.value.session.producerEpoch;
        }
      }
      const first = await advance(expectedEpoch);
      if (first === BUDGET_EXPIRED) return timeoutOutcome();
      if (first.ok) return { ok: true, producerEpoch: first.value.producerEpoch };
      if (first.code === 'session_not_found') {
        // A refused session probes only: creating the row is what its tenant admission refused.
        if (input.recoverMissing === false)
          return { ok: false, kind: 'not_hosted', code: failureCode(first) };
        // The create-time precreate did not reach Session Sync. Create the identity at epoch 0 and
        // then commit this incarnation's deterministic transition, so a replay returns epoch 1
        // instead of advancing a live wrapper a second time.
        const created = await withBudget(currentBudget =>
          lifecycleClient(env, 'precreate', ctx, input, currentBudget)
        );
        if (created === BUDGET_EXPIRED) return timeoutOutcome();
        if (created.kind !== 'client') {
          return {
            ok: false,
            kind: 'unavailable',
            code: created.kind === 'unconfigured' ? first.code : created.code,
          };
        }
        if (expired()) return timeoutOutcome();
        const createdResult = await withinBudget(
          created.client.precreateHostedSession(input.kiloSessionId, {
            version: 1,
            principal: hostedPrincipal(input.userId, input.organizationId),
            cloudAgentSessionId: input.cloudAgentSessionId,
          }),
          signal
        );
        if (createdResult === BUDGET_EXPIRED) return timeoutOutcome();
        if (expired()) return timeoutOutcome();
        if (!createdResult.ok) {
          const code = failureCode(createdResult);
          if (createdResult.code === HOSTED_STORAGE_LIMIT_CODE)
            return { ok: false, kind: 'refused', code: HOSTED_STORAGE_LIMIT_CODE };
          if (NOT_HOSTED_CODES.has(createdResult.code))
            return { ok: false, kind: 'not_hosted', code };
          logFailure('precreate', code, input);
          return { ok: false, kind: 'unavailable', code };
        }
        const recovered = await advance(0);
        if (recovered === BUDGET_EXPIRED) return timeoutOutcome();
        if (recovered.ok) return { ok: true, producerEpoch: recovered.value.producerEpoch };
        const code = failureCode(recovered);
        logFailure('advance_lease', code, input);
        return { ok: false, kind: 'unavailable', code };
      }
      if (first.code === 'epoch_conflict') {
        // The persisted epoch is stale. Read the committed one and retry once; a second conflict
        // is reported rather than retried, so a fencing loop never writes an unbounded number of
        // calls.
        const read = await withBudget(currentBudget =>
          readHostedBinding(env, ctx, input, currentBudget)
        );
        if (read === BUDGET_EXPIRED) return timeoutOutcome();
        if (read.kind !== 'bound') return { ok: false, kind: read.kind, code: read.code };
        const second = await advance(read.value.session.producerEpoch);
        if (second === BUDGET_EXPIRED) return timeoutOutcome();
        if (second.ok) return { ok: true, producerEpoch: second.value.producerEpoch };
        const code = failureCode(second);
        logFailure('advance_lease', code, input);
        return { ok: false, kind: 'unavailable', code };
      }
      const code = failureCode(first);
      if (NOT_HOSTED_CODES.has(first.code)) return { ok: false, kind: 'not_hosted', code };
      logFailure('advance_lease', code, input);
      return { ok: false, kind: 'unavailable', code };
    },
    input.signal
  );
}

/**
 * Mirrors a status transition, activity mark, or conditional generated title into the hosted
 * summary. A user rename goes through the rename route instead; `generatedTitle` is applied
 * atomically by Session Sync only when no real title exists yet, so it never clobbers a user
 * rename. A failure is recorded and never affects the turn.
 */
export async function updateHostedSessionMetadata(
  env: HostedLifecycleEnv,
  ctx: SecretsExecutionContext | undefined,
  input: HostedSessionIdentity & {
    status?: string | null;
    activityAt?: number;
    generatedTitle?: string;
    timeoutMs?: number;
  }
): Promise<boolean> {
  if (
    input.status === undefined &&
    input.activityAt === undefined &&
    input.generatedTitle === undefined
  ) {
    return true;
  }
  const update = (client: SessionSyncInternalClient) =>
    client.updateHostedMetadata(input.kiloSessionId, {
      version: 1,
      principal: hostedPrincipal(input.userId, input.organizationId),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.activityAt === undefined ? {} : { activityAt: input.activityAt }),
      ...(input.generatedTitle === undefined ? {} : { generatedTitle: input.generatedTitle }),
    });
  const finish = (
    result: Awaited<ReturnType<SessionSyncInternalClient['updateHostedMetadata']>>
  ): boolean => {
    if (result.ok) return true;
    if (result.code === 'session_not_found' || result.code === 'session_type_conflict') {
      return false;
    }
    logFailure('metadata', failureCode(result), input);
    return false;
  };
  const timeoutMs = input.timeoutMs === undefined ? undefined : Math.max(0, input.timeoutMs);
  if (timeoutMs === undefined) {
    const sync = await lifecycleClient(env, 'metadata', ctx, input);
    if (sync.kind !== 'client') return false;
    return finish(await update(sync.client));
  }
  if (!(timeoutMs > 0)) return false;
  const deadlineAt = Date.now() + timeoutMs;
  return await withTimeoutSignal(timeoutMs, async signal => {
    const budget: LifecycleBudget = { deadlineAt, signal };
    const sync = await withinBudget(lifecycleClient(env, 'metadata', ctx, input, budget), signal);
    if (sync === BUDGET_EXPIRED || sync.kind !== 'client') return false;
    const result = await withinBudget(update(sync.client), signal);
    if (result === BUDGET_EXPIRED) return false;
    return finish(result);
  });
}
