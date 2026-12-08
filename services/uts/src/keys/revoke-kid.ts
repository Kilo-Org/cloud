import {
  RevokeKidAnswerSchema,
  RevokeKidRequestSchema,
  UTS_KEYS_REVOKE_KID_SCOPE,
  signerOfTokenKid,
} from '@kilocode/uts-contracts';
import type { RemoveKidResult } from '../dos/UtsSignerDO';
import type { KidRemoval } from './lifecycle';
import { jsonResponse } from '../responses';
import type { FeedPublish } from '../revocation/publish';
import type { FeedEntry } from '../revocation/entries';
import type { ServiceTokenCheck, ServiceTokenVerifier } from '../subjects/service-tokens';

/**
 * `POST /internal/keys/revoke-kid` (design 5.7): the emergency removal of one token signing key.
 * An authenticated staff action takes the `kid` of a key a signer publishes; the signer object
 * removes it at once (so nothing signs under it again) and the identity store records the feed
 * entry that makes every verifier reject the tokens it signed. The `kid` is public; the route
 * never accepts or returns key material.
 *
 * The order is fail-closed. The signer removes first, and `removeKid` is idempotent: a repeated
 * call for the same `kid`, inside its removal window, answers the same removal. Only then does the
 * revocation row and its audit row commit in one transaction, and only then does the feed publish.
 * A failure at either step answers an error, so the operator retries against the same removal;
 * nothing reports success that did not commit.
 */
export type RevokeKidDeps = {
  /** The STS check of the route's one scope (src/subjects/service-tokens.ts). */
  callers: ServiceTokenVerifier;
  /** The signer object's `removeKid`; a deploy error or an unknown `kid` answers without a write. */
  removeKid: (kid: string) => Promise<RemoveKidResult>;
  /** The revocation row and its audit row, one transaction; null while the store is unbound. */
  record:
    | ((kid: string, removal: KidRemoval, workload: string) => Promise<FeedEntry[]>)
    | null;
  publish: FeedPublish;
};

function callerFailure(caller: Exclude<ServiceTokenCheck, { status: 'verified' }>): Response {
  switch (caller.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer' });
    case 'unavailable':
      return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
        'Retry-After': String(caller.retryAfterSeconds),
      });
    case 'insufficient_scope':
    case 'workload_refused':
      return jsonResponse({ error: 'insufficient_scope' }, 403);
  }
}

function logFailure(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ event, ...fields }));
}

export async function handleRevokeKid(
  request: Request,
  deps: RevokeKidDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const caller = await deps.callers(
    request.headers.get('Authorization'),
    UTS_KEYS_REVOKE_KID_SCOPE
  );
  if (caller.status !== 'verified') return callerFailure(caller);
  const body = RevokeKidRequestSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return jsonResponse({ error: 'invalid_request' }, 400);
  const { kid } = body.data;
  // The contract's schema already proves the shape; this keeps the signer index the removal row
  // and the answer carry from being re-derived from an unparseable value.
  const signer = signerOfTokenKid(kid);
  if (signer === null) return jsonResponse({ error: 'invalid_request' }, 400);

  const removed = await deps.removeKid(kid);
  if (removed.status === 'misconfigured') {
    logFailure('uts.keys.revoke_kid.misconfigured', { kid, signer, reason: removed.reason });
    return jsonResponse({ error: 'signer_misconfigured' }, 500);
  }
  if (removed.status === 'unknown_kid') {
    return jsonResponse({ error: 'unknown_kid' }, 404);
  }
  if (deps.record === null) {
    logFailure('uts.keys.revoke_kid.store_unavailable', { kid, signer });
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '5' });
  }
  let entries: FeedEntry[];
  try {
    entries = await deps.record(kid, removed.removal, caller.workload);
  } catch (error) {
    // No row committed. The removal stands, and a retry answers the same one.
    logFailure('uts.keys.revoke_kid.record_failed', { kid, signer, error: String(error) });
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '5' });
  }
  const published = await deps.publish(entries);
  if (published !== 'published') {
    // The row is durable and each feed object's backfill adds it within its next runs; the alert is
    // what tells an operator that the immediate publish did not land.
    logFailure('uts.keys.revoke_kid.unpublished', { kid, signer, outcome: published });
  }
  console.log(JSON.stringify({ event: 'uts.keys.revoke_kid',
    kid,
    signer,
    revokeUntil: removed.removal.revokeUntil,
    workload: caller.workload,
    published,
  }));
  return jsonResponse(
    RevokeKidAnswerSchema.parse({
      kid,
      signer,
      revokeUntil: removed.removal.revokeUntil,
    }),
    200
  );
}
