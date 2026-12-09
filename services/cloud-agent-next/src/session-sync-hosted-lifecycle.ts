import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE } from '@kilocode/sts-contracts';
import {
  createSessionSyncInternalClient,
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

export type HostedLifecycleEnv = {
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
 * The typed client for one call. It returns null when the deployment does not bind Session Sync
 * or STS: a non-production profile keeps the existing ingest-only behavior and records the gap.
 */
async function lifecycleClient(
  env: HostedLifecycleEnv,
  operation: LifecycleOperation,
  ctx?: SecretsExecutionContext,
  identity?: HostedSessionIdentity
) {
  const binding = env.SESSION_SYNC;
  if (binding === undefined || env.STS === undefined) {
    logFailure(operation, 'binding_missing', identity);
    return null;
  }
  const read = await readStsToken(
    env.STS,
    {
      audience: STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE.audience,
      scope: STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE.scope,
    },
    ctx
  );
  if (read.kind !== 'token') {
    logFailure(operation, read.reason, identity);
    return null;
  }
  return createSessionSyncInternalClient({
    origin: SESSION_SYNC_ORIGIN,
    token: read.token,
    fetch: (input, init) => binding.fetch(input, init),
  });
}

/**
 * Precreates the hosted session before any sandbox exists. A create never adopts an existing row;
 * a retry of the same create replays as a no-op. A failure is recorded and never fails the Cloud
 * Agent create: the PostgreSQL ownership row remains the authority, and the backfill reconciles a
 * session whose precreate did not reach Session Sync.
 */
export async function precreateHostedSession(
  env: HostedLifecycleEnv,
  ctx: SecretsExecutionContext | undefined,
  input: HostedSessionIdentity & { createdOnPlatform?: string | null; title?: string }
): Promise<boolean> {
  const sync = await lifecycleClient(env, 'precreate', ctx, input);
  if (sync === null) return false;
  const request: HostedPrecreateRequest = {
    version: 1,
    principal: hostedPrincipal(input.userId, input.organizationId),
    cloudAgentSessionId: input.cloudAgentSessionId,
    ...(input.createdOnPlatform ? { createdOnPlatform: input.createdOnPlatform } : {}),
    ...(input.title ? { title: input.title } : {}),
  };
  const result = await sync.precreateHostedSession(input.kiloSessionId, request);
  if (result.ok) return true;
  logFailure('precreate', failureCode(result), input);
  return false;
}

/**
 * Reads an existing hosted row's committed binding, so a lost local state can recover the epoch
 * instead of fencing every later write. It names its own Cloud Agent session, so Session Sync
 * answers an already hosted identity as a no-op and changes nothing.
 */
async function readHostedBinding(
  env: HostedLifecycleEnv,
  ctx: SecretsExecutionContext | undefined,
  input: HostedSessionIdentity
): Promise<HostedPrecreateResponse | null> {
  const sync = await lifecycleClient(env, 'precreate', ctx, input);
  if (sync === null) return null;
  const result = await sync.precreateHostedSession(input.kiloSessionId, {
    version: 1,
    principal: hostedPrincipal(input.userId, input.organizationId),
    cloudAgentSessionId: input.cloudAgentSessionId,
  });
  if (result.ok) return result.value;
  logFailure('precreate', failureCode(result), input);
  return null;
}

export type LeaseAdvanceOutcome = { ok: true; producerEpoch: number } | { ok: false; code: string };

/**
 * Binds the verified `(allocationId, wrapperInstanceId)` incarnation to its committed producer
 * epoch. The transition is named by both ids, so a replay of the same incarnation returns the
 * committed epoch instead of advancing it again, while a same-allocation wrapper restart produces
 * a different transition and fences the old wrapper's already-admitted writes.
 *
 * `expectedEpoch` is the last epoch this session persisted. When it is absent or stale, the
 * committed binding is read from Session Sync first, so a lost local state recovers instead of
 * fencing the session forever.
 */
export async function advanceHostedLease(
  env: HostedLifecycleEnv,
  ctx: SecretsExecutionContext | undefined,
  input: HostedSessionIdentity & {
    allocationID: string;
    wrapperInstanceID: string;
    expectedEpoch: number | null;
    transitionId: string;
  }
): Promise<LeaseAdvanceOutcome> {
  const sync = await lifecycleClient(env, 'advance_lease', ctx, input);
  if (sync === null) return { ok: false, code: 'binding_missing' };
  const advance = (expectedEpoch: number) =>
    sync.advanceProducerLease(input.kiloSessionId, {
      version: 1,
      principal: hostedPrincipal(input.userId, input.organizationId),
      expectedEpoch,
      transitionId: input.transitionId,
      nextAllocationID: input.allocationID,
    });
  const expectedEpoch =
    input.expectedEpoch ?? (await readHostedBinding(env, ctx, input))?.session.producerEpoch;
  if (expectedEpoch === undefined) return { ok: false, code: 'lease_unavailable' };
  const first = await advance(expectedEpoch);
  if (first.ok) return { ok: true, producerEpoch: first.value.producerEpoch };
  if (first.code === 'session_not_found') {
    // The create-time precreate did not reach Session Sync. Creating the hosted row now, with the
    // allocation, makes this incarnation its first producer at epoch 1.
    const created = await lifecycleClient(env, 'precreate', ctx, input);
    if (created === null) return { ok: false, code: first.code };
    const createdResult = await created.precreateHostedSession(input.kiloSessionId, {
      version: 1,
      principal: hostedPrincipal(input.userId, input.organizationId),
      cloudAgentSessionId: input.cloudAgentSessionId,
      allocationID: input.allocationID,
    });
    if (createdResult.ok) {
      return { ok: true, producerEpoch: createdResult.value.session.producerEpoch };
    }
    logFailure('precreate', failureCode(createdResult), input);
    return { ok: false, code: failureCode(createdResult) };
  }
  if (first.code === 'epoch_conflict') {
    // The persisted epoch is stale. Read the committed one and retry once; a second conflict is
    // reported rather than retried, so a fencing loop never writes an unbounded number of calls.
    const reported = await readHostedBinding(env, ctx, input);
    if (reported === null) return { ok: false, code: first.code };
    const second = await advance(reported.session.producerEpoch);
    if (second.ok) return { ok: true, producerEpoch: second.value.producerEpoch };
    logFailure('advance_lease', failureCode(second), input);
    return { ok: false, code: failureCode(second) };
  }
  logFailure('advance_lease', failureCode(first), input);
  return { ok: false, code: failureCode(first) };
}

/**
 * Mirrors a status transition and its activity mark into the hosted summary. A user rename goes
 * through the rename route instead, so this never sets a title: the CLI's generated title is not
 * the user's title override. A failure is recorded and never affects the turn.
 */
export async function updateHostedSessionMetadata(
  env: HostedLifecycleEnv,
  ctx: SecretsExecutionContext | undefined,
  input: HostedSessionIdentity & { status?: string | null; activityAt?: number }
): Promise<boolean> {
  if (input.status === undefined && input.activityAt === undefined) return true;
  const sync = await lifecycleClient(env, 'metadata', ctx, input);
  if (sync === null) return false;
  const result = await sync.updateHostedMetadata(input.kiloSessionId, {
    version: 1,
    principal: hostedPrincipal(input.userId, input.organizationId),
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(input.activityAt === undefined ? {} : { activityAt: input.activityAt }),
  });
  if (result.ok) return true;
  if (result.code === 'session_not_found' || result.code === 'session_type_conflict') return false;
  logFailure('metadata', failureCode(result), input);
  return false;
}
