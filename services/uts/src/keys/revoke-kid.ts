import {
  RevokeKidAnswerSchema,
  RevokeKidRequestSchema,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_STAFF_AUTHORIZATION_HEADER,
  signerOfOidcKid,
  signerOfSignerKid,
} from '@kilocode/uts-contracts';
import type { RemoveKidResult } from '../dos/UtsSignerDO';
import { staffFailure, type StaffCheck } from '../operator/staff';
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';
import type { FeedEntry } from '../revocation/entries';
import type { FeedPublish } from '../revocation/publish';
import { callerFailure, type ServiceTokenVerifier } from '../subjects/service-tokens';
import type { KidRemoval } from './lifecycle';

/**
 * `POST /internal/keys/revoke-kid` (design 5.7): the emergency removal of one signing key of a
 * signer object: a token key (`uts-token-`) or an `ES384` OIDC key (`uts-oidc-`).
 *
 * Two credentials are required, so neither side alone can remove a production key:
 * - an STS service token for `uts:keys.revoke-kid` from the `web` workload, which proves the admin
 *   console asked;
 * - the approving operator's own UTS access token for the same scope, minted from their live
 *   browser session after a passkey step-up, which proves a named staff account approved. The
 *   route checks the account against the staff list and re-reads the session's passkey freshness.
 *
 * A staff token can also carry a signed `decision_binding` for one exact removal (`revoke_kid`
 * and its target kid). A token that carries one removes only that exact kid: any other action or
 * kid refuses 403 before any write. A token with no binding still removes while the Web
 * confirmation UI migrates (dual-accept), but the route logs
 * `uts.keys.revoke_kid.unbound_staff_token` for every such call so the migration stays visible.
 *
 * An OIDC key also leaves every key-set shard's held keys, since relying parties read the key set
 * and never the feed: a shard would otherwise publish it for up to 24 hours of a signer failure.
 * That runs last, so a hung shard never delays the audit row or the feed entry, and a shard that
 * did not confirm answers 503.
 *
 * The signer object removes the key at once (so nothing signs under it again); the identity store
 * then records the feed entry and the audit row that names the operator, in one transaction, and
 * the feed publishes the entry. The order is fail-closed: a signer that cannot be called, a
 * failed store write, or a publish that no feed object confirmed answers 503, never 200. The
 * signer's `removeKid` is idempotent, so a retry answers the same removal; the store's write keeps
 * the later window, so a retry never extends it.
 */
export type RevokeKidDeps = {
  /** The STS check of the route's one scope (src/subjects/service-tokens.ts). */
  callers: ServiceTokenVerifier;
  /** The approving operator's token: signature, scope, staff list and live passkey step-up. */
  staff: (authorization: string | null) => Promise<StaffCheck>;
  /** The signer object's `removeKid`; a deploy error or an unknown `kid` answers without a write. */
  removeKid: (kid: string) => Promise<RemoveKidResult>;
  /** Drops a removed OIDC key from every key-set shard; throws unless all confirm. */
  evictOidcKid: (kid: string) => Promise<void>;
  /** The revocation row and its audit row, one transaction. */
  record: (
    kid: string,
    removal: KidRemoval,
    staff: { accountId: string; sessionId: string }
  ) => Promise<FeedEntry[]>;
  publish: FeedPublish;
};

const retryLater = (seconds: number) =>
  jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': String(seconds) });

function logFailure(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ event, ...fields }));
}

function logWarning(event: string, fields: Record<string, unknown>): void {
  console.warn(JSON.stringify({ event, ...fields }));
}

export async function handleRevokeKid(request: Request, deps: RevokeKidDeps): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  // The body is read, bounded and under a deadline, before either credential is checked: nothing
  // the caller controls then waits between the staff check and the removal it admits.
  const raw = await readBoundedJson(request, 1024);
  const caller = await deps.callers(
    request.headers.get('Authorization'),
    UTS_KEYS_REVOKE_KID_SCOPE
  );
  if (caller.status !== 'verified') return callerFailure(caller);
  const staff = await deps.staff(request.headers.get(UTS_STAFF_AUTHORIZATION_HEADER));
  if (staff.status !== 'ok') return staffFailure(staff);

  const body = RevokeKidRequestSchema.safeParse(raw);
  if (!body.success) return jsonResponse({ error: 'invalid_request' }, 400);
  const { kid } = body.data;
  const signer = signerOfSignerKid(kid);
  if (signer === null) return jsonResponse({ error: 'invalid_request' }, 400);
  // A bound staff token removes only the exact kid its approval named; refuse before any write.
  // An unbound token proceeds (dual-accept) and leaves the warning that tracks remaining callers.
  const binding = staff.decisionBinding;
  if (binding !== undefined && (binding.action !== 'revoke_kid' || binding.kid !== kid)) {
    logFailure('uts.keys.revoke_kid.decision_binding_mismatch', {
      kid,
      signer,
      staffSessionId: staff.sessionId,
    });
    return jsonResponse({ error: 'decision_binding_mismatch' }, 403);
  }
  if (binding === undefined) {
    logWarning('uts.keys.revoke_kid.unbound_staff_token', {
      kid,
      signer,
      staffSessionId: staff.sessionId,
    });
  }

  let removed: RemoveKidResult;
  try {
    removed = await deps.removeKid(kid);
  } catch (error) {
    logFailure('uts.keys.revoke_kid.signer_failed', { kid, signer, error: String(error) });
    return retryLater(5);
  }
  if (removed.status === 'unavailable') {
    logFailure('uts.keys.revoke_kid.signer_unavailable', { kid, signer });
    return retryLater(5);
  }
  if (removed.status === 'misconfigured' || removed.status === 'refused') {
    logFailure('uts.keys.revoke_kid.misconfigured', { kid, signer, reason: removed.reason });
    return jsonResponse({ error: 'signer_misconfigured' }, 500);
  }
  if (removed.status === 'unknown_kid') {
    return jsonResponse({ error: 'unknown_kid' }, 404);
  }
  const evictOidcIfNeeded = async (): Promise<boolean> => {
    if (signerOfOidcKid(kid) === null) return true;
    try {
      await deps.evictOidcKid(kid);
      return true;
    } catch (error) {
      logFailure('uts.keys.revoke_kid.evict_failed', { kid, signer, error: String(error) });
      return false;
    }
  };
  let entries: FeedEntry[];
  try {
    entries = await deps.record(kid, removed.removal, {
      accountId: staff.accountId,
      sessionId: staff.sessionId,
    });
  } catch (error) {
    // No row committed. The removal stands, and a retry answers the same one. Still evict an OIDC
    // key from key-set shards so relying-party JWKS recall does not depend on store availability.
    logFailure('uts.keys.revoke_kid.record_failed', { kid, signer, error: String(error) });
    await evictOidcIfNeeded();
    return retryLater(5);
  }
  const published = await deps.publish(entries);
  // Also after a failed publish: relying parties never read the feed.
  const evicted = await evictOidcIfNeeded();
  if (published !== 'published') {
    // The row is durable and each feed object's backfill adds it within its next runs, but the
    // caller asked for a revocation now: answer a retry rather than success.
    logFailure('uts.keys.revoke_kid.unpublished', { kid, signer, outcome: published });
    return retryLater(5);
  }
  if (!evicted) return retryLater(5);
  console.log(
    JSON.stringify({
      event: 'uts.keys.revoke_kid',
      kid,
      signer,
      revokeUntil: removed.removal.revokeUntil,
      workload: caller.workload,
      staffSessionId: staff.sessionId,
      published,
    })
  );
  return jsonResponse(
    RevokeKidAnswerSchema.parse({ kid, signer, revokeUntil: removed.removal.revokeUntil }),
    200
  );
}
