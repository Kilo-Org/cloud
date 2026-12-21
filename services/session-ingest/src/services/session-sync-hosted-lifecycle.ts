import { stsBrokerProof, type StsBrokerEnv } from '../secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE } from '@kilocode/sts-contracts';
import {
  createSessionSyncInternalClient,
  type SessionSyncInternalResult,
} from '@kilocode/worker-utils/session-sync-internal-client';
import type { SessionSyncPrincipal } from '@kilocode/worker-utils/session-sync-internal-contract';
import { readStsToken, type StsBinding } from '@kilocode/worker-utils/sts-sender';

/**
 * Session Ingest's client of the Session Sync hosted-lifecycle routes. The durable worktree
 * deletion journal tombstones the sessions it deletes, and a user rename updates the hosted
 * summary; neither creates or advances a hosted session, which stays the Cloud Agent control
 * plane's authority.
 *
 * A service binding ignores the URL host, so the origin only gives the client a base for the
 * route paths.
 */
const SESSION_SYNC_ORIGIN = 'https://session-sync';

export type SessionSyncLifecycleEnv = StsBrokerEnv & {
  /**
   * The STS broker. The secret bundle alone is not enough to mint a service token, so a test
   * that holds only the bundle degrades to the PostgreSQL-only behavior.
   */
  STS?: Partial<Pick<StsBinding, 'mintTokens'>>;
  SESSION_SYNC?: Fetcher;
};

type LifecycleOperation = 'delete' | 'metadata';

/** One structured line per refusal or transport failure: operation and stable code only. */
function logLifecycleFailure(operation: LifecycleOperation, code: string): void {
  console.warn(JSON.stringify({ event: 'session_ingest_session_sync_failed', operation, code }));
}

function logLifecycleUnavailable(operation: LifecycleOperation, reason: string): void {
  console.warn(
    JSON.stringify({ event: 'session_ingest_session_sync_unavailable', operation, reason })
  );
}

/**
 * The token for one call, or why the dual write cannot run.
 *
 * `unconfigured` means this deployment binds no Session Sync service or no STS broker (a test
 * deployment), so the caller keeps its PostgreSQL-only behavior. `failed` means the bindings
 * ARE present and the token could not be minted: that is a transient dependency failure,
 * and a deletion must fail so its durable journal retries instead of committing an orphan.
 */
type TokenRead =
  | { kind: 'token'; token: string; binding: Fetcher }
  | { kind: 'unconfigured' }
  | { kind: 'failed'; code: string };

/**
 * The STS binding itself, never a detached or re-bound copy of its method. A Workers RPC method
 * runs only when it is called on its own stub: workerd answers "The RPC receiver does not implement
 * the method" for a bound copy, even though the copy keeps the stub as `this`.
 */
function mintsTokens(sts: SessionSyncLifecycleEnv['STS']): sts is Pick<StsBinding, 'mintTokens'> {
  return sts !== undefined && typeof sts.mintTokens === 'function';
}

async function readToken(
  env: SessionSyncLifecycleEnv,
  operation: LifecycleOperation,
  ctx?: SecretsExecutionContext
): Promise<TokenRead> {
  const binding = env.SESSION_SYNC;
  const sts = env.STS;
  if (binding === undefined || !mintsTokens(sts)) {
    logLifecycleUnavailable(operation, 'binding_missing');
    return { kind: 'unconfigured' };
  }
  const read = await readStsToken(
    sts,
    {
      audience: STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE.audience,
      scope: STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE.scope,
    },
    ctx,
    { brokerProof: stsBrokerProof(env) }
  );
  if (read.kind !== 'token') {
    logLifecycleUnavailable(operation, read.reason);
    return { kind: 'failed', code: read.reason };
  }
  return { kind: 'token', token: read.token, binding };
}

function client(input: { binding: Fetcher; token: string }) {
  return createSessionSyncInternalClient({
    origin: SESSION_SYNC_ORIGIN,
    token: input.token,
    fetch: (request, init) => input.binding.fetch(request, init),
  });
}

function principalFor(input: {
  kiloUserId: string;
  organizationId?: string | null;
}): SessionSyncPrincipal {
  return {
    userID: input.kiloUserId,
    tenant: input.organizationId
      ? { type: 'organization', id: input.organizationId }
      : { type: 'user', id: input.kiloUserId },
  };
}

/**
 * The result of one tombstone. `deleted` and `missing` are both success: a session that never
 * reached Session Sync has nothing to remove. `failed` is a refusal and must not be ignored;
 * `unavailable` means this deployment cannot reach Session Sync at all, which only a
 * deployment without STS or a service binding can produce.
 */
export type TombstoneOutcome = 'deleted' | 'missing' | 'failed' | 'unavailable';

/**
 * Tombstones one session in Session Sync through the ownership-bound journal cleanup: the stored
 * Cloud Agent binding must still equal `cloudAgentSessionId`, so a session whose organization
 * membership ended since the deletion was authorized still finishes.
 */
export async function tombstoneSessionSyncSession(input: {
  env: SessionSyncLifecycleEnv;
  ctx?: SecretsExecutionContext;
  kiloUserId: string;
  organizationId?: string | null;
  kiloSessionId: string;
  cloudAgentSessionId: string;
}): Promise<TombstoneOutcome> {
  const token = await readToken(input.env, 'delete', input.ctx);
  if (token.kind === 'unconfigured') return 'unavailable';
  if (token.kind === 'failed') return 'failed';
  const sync = client(token);
  const result = await sync.deleteHostedSession(input.kiloSessionId, {
    version: 1,
    principal: principalFor(input),
    cleanup: { mode: 'authorized_journal', cloudAgentSessionId: input.cloudAgentSessionId },
  });
  if (result.ok) return 'deleted';
  // A session that never reached Session Sync has no hosted state to remove. A type conflict,
  // source conflict or any other refusal is a mismatch the deletion must not silence.
  if (result.code === 'session_not_found') return 'missing';
  logLifecycleFailure('delete', failureCode(result));
  return 'failed';
}

/**
 * Applies a tombstone outcome to a deletion: a refusal blocks it so a retry finishes the
 * tombstone, while a deployment that cannot reach Session Sync keeps its existing behavior.
 */
export function assertTombstoneSettled(outcome: TombstoneOutcome): void {
  if (outcome === 'failed') throw new Error('session_sync_tombstone_failed');
}

/**
 * Mirrors a user rename into the hosted session metadata. The rename already changed the
 * PostgreSQL row; this only updates Session Sync's copy of the effective title.
 *
 * Returns `true` when Session Sync accepted the update, `false` on a refusal, and `null` when the
 * deployment cannot reach Session Sync. A session that never reached Session Sync, or a plain
 * local row, is skipped without a refusal line: the backfill reconciles it later.
 */
export async function updateSessionSyncMetadata(input: {
  env: SessionSyncLifecycleEnv;
  ctx?: SecretsExecutionContext;
  kiloUserId: string;
  organizationId?: string | null;
  kiloSessionId: string;
  title: string;
}): Promise<boolean | null> {
  const token = await readToken(input.env, 'metadata', input.ctx);
  if (token.kind === 'unconfigured') return null;
  if (token.kind === 'failed') return false;
  const sync = client(token);
  // The hosted metadata title is the user's override, so a user rename is the only writer that
  // sets it; the CLI's generated title never replaces it.
  const result = await sync.updateHostedMetadata(input.kiloSessionId, {
    version: 1,
    principal: principalFor(input),
    title: input.title,
  });
  if (result.ok) return true;
  if (result.code === 'session_not_found' || result.code === 'session_type_conflict') return null;
  logLifecycleFailure('metadata', failureCode(result));
  return false;
}

/** The service's stable error code, or the transport class, never a message or an identifier. */
function failureCode(result: Extract<SessionSyncInternalResult<unknown>, { ok: false }>): string {
  return result.status === null ? result.code : `${result.status}:${result.code}`;
}
