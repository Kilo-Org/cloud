import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { auditClientId, writeAuditEvent } from '../audit/write';
import {
  type IdentityStore,
  type IdentityStoreRun,
  type UtsDb,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import type { MintClient } from '../scopes/policy';
import { base64url, sha256 } from '../token/credentials';
import { classifyFailure } from './errors';

/**
 * The denied row of a refused token grant (src/oauth/token-endpoint.ts). The row names the client
 * and the refusal, never a token, a code or a subject: a refusal of the token endpoint names no
 * account, so the row's actor is UTS itself. One row per client and refusal kind per minute in
 * each isolate bounds a caller that repeats a refusal, without one client's refusals ever
 * suppressing another client's denied row.
 */

/** How long one refusal kind writes no second denied row in one isolate. */
export const REFUSAL_AUDIT_INTERVAL_MS = 60_000;

/** How many per-client refusal windows one isolate holds at most. */
export const REFUSAL_AUDIT_WINDOWS_MAX = 1024;

/**
 * Whether a token endpoint answer keeps its reserved refusal slot: every 4xx refusal does,
 * including the ones a grant statement already ran for (`access_denied`, `invalid_scope`,
 * `invalid_target`, `invalid_dpop_proof`), except the expected device-polling and retry
 * outcomes and the RFC 9449 nonce challenge (`use_dpop_nonce`), which are not refusals of a
 * grant at all.
 */
export function tokenErrorKeepsRefusalSlot(status: number, error: unknown): boolean {
  if (status < 400 || status >= 500) return false;
  return (
    error !== 'authorization_pending' &&
    error !== 'slow_down' &&
    error !== 'temporarily_unavailable' &&
    error !== 'use_dpop_nonce'
  );
}

export type TokenRefusal = {
  grantType: string;
  clientKind: MintClient['kind'];
  /** The outcome that refused the grant, such as `invalid_grant` or `dpop_replay`. */
  reason: string;
  /**
   * The client the request named. A first-party id is a registered public id; a third-party id
   * is a URL a caller supplied unverified, so the row carries only its hash.
   */
  clientId: string;
};

export type TokenRefusals = {
  /** Writes one denied row; a failure is logged and changes nothing else. */
  write(environment: UtsEnvironment, refusal: TokenRefusal): Promise<void>;
  /** Hands background work to the request's `waitUntil`, so a refusal never waits on its audit. */
  background(work: Promise<unknown>): void;
  /** The last denied row of each refusal kind, per isolate. */
  windows: Map<string, number>;
  now: () => number;
};

/** The logged reference of a third-party client id: its hash, never the caller-supplied URL. */
export async function thirdPartyClientReference(clientId: string): Promise<string> {
  return `sha256:${base64url(await sha256(clientId))}`;
}

/** The client reference of a refusal: raw for a first-party id, its hash for a third party's. */
async function clientReference(refusal: TokenRefusal): Promise<string> {
  return refusal.clientKind === 'first_party'
    ? await auditClientId(refusal.clientId)
    : await thirdPartyClientReference(refusal.clientId);
}

async function writeTokenRefusal(
  db: UtsDb,
  environment: UtsEnvironment,
  refusal: TokenRefusal,
  clientId: string
): Promise<void> {
  await writeAuditEvent(db, {
    environment,
    type: 'ai.kilo.uts.token.denied',
    classUid: 6003,
    activityId: 1,
    outcome: 'denied',
    outcomeDetail: refusal.reason,
    accountId: null,
    actor: { kind: 'system', id: 'uts' },
    attributes: {
      grantType: refusal.grantType,
      clientKind: refusal.clientKind,
      clientId,
      reason: refusal.reason,
    },
  });
}

/**
 * Writes one denied row over `run` (a request session's access inside `POST /token`, otherwise
 * `withIdentityStore`). Computes the client reference before asking `run` to open a connection.
 */
export function tokenRefusalWriter(run: IdentityStoreRun): TokenRefusals['write'] {
  return async (environment, refusal) => {
    const clientId = await clientReference(refusal);
    await run((store: IdentityStore) =>
      store.drizzle(db => writeTokenRefusal(db, environment, refusal, clientId))
    );
  };
}

/** Each call opens one identity-store connection and closes it in the background. */
export function tokenRefusalAccess(
  connectionString: string,
  context: WaitUntil
): TokenRefusals['write'] {
  return tokenRefusalWriter(work => withIdentityStore(connectionString, context, work));
}

/**
 * Writes the denied row of a refusal at most once per kind per minute in this isolate, in the
 * background: the window is taken before the write, so concurrent refusals write one row, and a
 * failed or slow write is logged and changes nothing else.
 */
export function auditTokenRefusal(
  refusals: TokenRefusals,
  environment: UtsEnvironment,
  refusal: TokenRefusal
): void {
  // A registered client id (first-party or confidential web) stands in the in-isolate window key
  // only, so one registered client's refusals never suppress another's row; the written row
  // still carries only its hashed reference. A third-party client id is an unverified
  // caller-supplied URL, so third-party refusals share one window per refusal kind rather than
  // letting distinct URLs bypass the window and evict live registered-client windows. The window
  // is taken synchronously before the write, so concurrent refusals write one row.
  const key =
    refusal.clientKind !== 'third_party'
      ? `${refusal.grantType} ${refusal.clientKind} ${refusal.reason} ${refusal.clientId}`
      : `${refusal.grantType} ${refusal.clientKind} ${refusal.reason}`;
  const now = refusals.now();
  const last = refusals.windows.get(key);
  if (last !== undefined && now - last < REFUSAL_AUDIT_INTERVAL_MS) return;
  if (last !== undefined) refusals.windows.delete(key);
  if (last === undefined && refusals.windows.size >= REFUSAL_AUDIT_WINDOWS_MAX) {
    for (const [held, heldAt] of refusals.windows) {
      if (now - heldAt >= REFUSAL_AUDIT_INTERVAL_MS) refusals.windows.delete(held);
    }
    // Still full of live windows: the oldest-held client loses its suppression, never its row.
    while (refusals.windows.size >= REFUSAL_AUDIT_WINDOWS_MAX) {
      const oldest = refusals.windows.keys().next().value;
      if (oldest === undefined) break;
      refusals.windows.delete(oldest);
    }
  }
  refusals.windows.set(key, now);
  refusals.background(
    refusals.write(environment, refusal).catch(error => classifyFailure(error, 'token_refusal'))
  );
}
