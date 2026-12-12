import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { auditClientId, writeAuditEvent } from '../audit/write';
import { type IdentityStore, type UtsDb, type WaitUntil, withIdentityStore } from '../db/client';
import type { MintClient } from '../scopes/policy';
import { base64url, sha256 } from '../token/credentials';
import { classifyFailure } from './errors';

/**
 * The denied row of a refused token grant (src/oauth/token-endpoint.ts). The row names the client
 * and the refusal, never a token, a code or a subject: a refusal of the token endpoint names no
 * account, so the row's actor is UTS itself. One row per kind per minute in each isolate bounds
 * a caller that repeats a refusal.
 */

/** How long one refusal kind writes no second denied row in one isolate. */
export const REFUSAL_AUDIT_INTERVAL_MS = 60_000;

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

/** The client reference of a refusal: raw for a first-party id, its hash for a third party's. */
async function clientReference(refusal: TokenRefusal): Promise<string> {
  return refusal.clientKind === 'first_party'
    ? await auditClientId(refusal.clientId)
    : `sha256:${base64url(await sha256(refusal.clientId))}`;
}

async function writeTokenRefusal(
  tx: UtsDb,
  environment: UtsEnvironment,
  refusal: TokenRefusal
): Promise<void> {
  await writeAuditEvent(tx, {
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
      clientId: await clientReference(refusal),
      reason: refusal.reason,
    },
  });
}

/** Each call opens one identity-store connection and closes it in the background. */
export function tokenRefusalAccess(
  connectionString: string,
  context: WaitUntil
): TokenRefusals['write'] {
  return async (environment, refusal) => {
    await withIdentityStore(connectionString, context, (store: IdentityStore) =>
      store.transaction(tx => writeTokenRefusal(tx, environment, refusal))
    );
  };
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
  const key = `${refusal.grantType} ${refusal.clientKind} ${refusal.reason}`;
  const now = refusals.now();
  const last = refusals.windows.get(key);
  if (last !== undefined && now - last < REFUSAL_AUDIT_INTERVAL_MS) return;
  refusals.windows.set(key, now);
  refusals.background(
    refusals.write(environment, refusal).catch(error => classifyFailure(error, 'token_refusal'))
  );
}
