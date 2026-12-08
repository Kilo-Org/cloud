import {
  RevokeKidAnswerSchema,
  RevokeKidRequestSchema,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_KEYS_STAFF_TOKEN_HEADER,
  signerOfTokenKid,
} from '@kilocode/uts-contracts';
import type { RemoveKidResult } from '../dos/UtsSignerDO';
import { jsonResponse } from '../responses';
import type { FeedEntry } from '../revocation/entries';
import type { FeedPublish } from '../revocation/publish';
import type { ServiceTokenCheck, ServiceTokenVerifier } from '../subjects/service-tokens';
import type { KidRemoval } from './lifecycle';

/**
 * `POST /internal/keys/revoke-kid` (design 5.7): the emergency removal of one token signing key.
 *
 * Two credentials are required, so neither side alone can remove a production key:
 * - an STS service token for `uts:keys.revoke-kid` from the `web` workload, which proves the admin
 *   console asked;
 * - the approving operator's own UTS access token for the same scope, minted from their live
 *   browser session after a passkey step-up, which proves a named staff account approved. The
 *   route checks the account against the staff list and re-reads the session's passkey freshness.
 *
 * The signer object removes the key at once (so nothing signs under it again); the identity store
 * then records the feed entry and the audit row that names the operator, in one transaction, and
 * the feed publishes the entry. The order is fail-closed: a signer that cannot be called, a
 * failed store write, or a publish that no feed object confirmed answers 503, never 200. The
 * signer's `removeKid` is idempotent, so a retry answers the same removal; the store's write keeps
 * the later window, so a retry never extends it.
 */
export type StaffCheck =
  | { status: 'ok'; accountId: string; sessionId: string }
  | { status: 'missing' | 'invalid' | 'not_staff' | 'step_up_required' | 'unavailable' };

export type RevokeKidDeps = {
  /** The STS check of the route's one scope (src/subjects/service-tokens.ts). */
  callers: ServiceTokenVerifier;
  /** The approving operator's token: signature, scope, staff list and live passkey step-up. */
  staff: (authorization: string | null) => Promise<StaffCheck>;
  /** The signer object's `removeKid`; a deploy error or an unknown `kid` answers without a write. */
  removeKid: (kid: string) => Promise<RemoveKidResult>;
  /** The revocation row and its audit row, one transaction; null while the store is unbound. */
  record:
    | ((
        kid: string,
        removal: KidRemoval,
        staff: { accountId: string; sessionId: string }
      ) => Promise<FeedEntry[]>)
    | null;
  publish: FeedPublish;
};

const retryLater = (seconds: number) =>
  jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': String(seconds) });

function callerFailure(caller: Exclude<ServiceTokenCheck, { status: 'verified' }>): Response {
  switch (caller.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer' });
    case 'unavailable':
      return retryLater(caller.retryAfterSeconds);
    case 'insufficient_scope':
    case 'workload_refused':
      return jsonResponse({ error: 'insufficient_scope' }, 403);
  }
}

function staffFailure(staff: Exclude<StaffCheck, { status: 'ok' }>): Response {
  switch (staff.status) {
    case 'missing':
      return jsonResponse({ error: 'staff_token_required' }, 401);
    case 'invalid':
      return jsonResponse({ error: 'invalid_staff_token' }, 401);
    case 'not_staff':
      return jsonResponse({ error: 'staff_required' }, 403);
    case 'step_up_required':
      return jsonResponse({ error: 'step_up_required' }, 403);
    case 'unavailable':
      return retryLater(5);
  }
}

function logFailure(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ event, ...fields }));
}

export async function handleRevokeKid(request: Request, deps: RevokeKidDeps): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const caller = await deps.callers(
    request.headers.get('Authorization'),
    UTS_KEYS_REVOKE_KID_SCOPE
  );
  if (caller.status !== 'verified') return callerFailure(caller);
  const staff = await deps.staff(request.headers.get(UTS_KEYS_STAFF_TOKEN_HEADER));
  if (staff.status !== 'ok') return staffFailure(staff);

  const body = RevokeKidRequestSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return jsonResponse({ error: 'invalid_request' }, 400);
  const { kid } = body.data;
  const signer = signerOfTokenKid(kid);
  if (signer === null) return jsonResponse({ error: 'invalid_request' }, 400);

  let removed: RemoveKidResult;
  try {
    removed = await deps.removeKid(kid);
  } catch (error) {
    logFailure('uts.keys.revoke_kid.signer_failed', { kid, signer, error: String(error) });
    return retryLater(5);
  }
  if (removed.status === 'misconfigured') {
    logFailure('uts.keys.revoke_kid.misconfigured', { kid, signer, reason: removed.reason });
    return jsonResponse({ error: 'signer_misconfigured' }, 500);
  }
  if (removed.status === 'unknown_kid') {
    return jsonResponse({ error: 'unknown_kid' }, 404);
  }
  if (deps.record === null) {
    logFailure('uts.keys.revoke_kid.store_unavailable', { kid, signer });
    return retryLater(5);
  }

  let entries: FeedEntry[];
  try {
    entries = await deps.record(kid, removed.removal, {
      accountId: staff.accountId,
      sessionId: staff.sessionId,
    });
  } catch (error) {
    // No row committed. The removal stands, and a retry answers the same one.
    logFailure('uts.keys.revoke_kid.record_failed', { kid, signer, error: String(error) });
    return retryLater(5);
  }
  const published = await deps.publish(entries);
  if (published !== 'published') {
    // The row is durable and each feed object's backfill adds it within its next runs, but the
    // caller asked for a revocation now: answer a retry rather than success.
    logFailure('uts.keys.revoke_kid.unpublished', { kid, signer, outcome: published });
    return retryLater(5);
  }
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
