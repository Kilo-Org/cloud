import { bearerTokenKid, checkAccountBearer, type AccessTokenKeys } from '../account/bearer';
import { withIdentityStore, type WaitUntil } from '../db/client';
import type { UtsConfig } from '../env';
import { readStaffStepUp } from '../keys/revoke-store';
import { jsonResponse } from '../responses';

/**
 * The approving operator's credential, as the two staff routes read it: the route's own scope, the
 * staff account list, and a live browser session whose passkey step-up is still fresh.
 */
export type StaffCheck =
  | { status: 'ok'; accountId: string; sessionId: string }
  | { status: 'missing' | 'invalid' | 'not_staff' | 'step_up_required' | 'unavailable' };

/**
 * One staff admission, shared by every route that takes two credentials: the STS workload token
 * proves the admin console asked, and this proves a named staff account approved from its own live
 * browser session. It re-reads the session on the primary identity store, so a session the operator
 * ended or a step-up that aged out is refused here even if the token is still valid.
 */
export function staffAdmission(params: {
  config: UtsConfig;
  context: WaitUntil;
  /** The primary identity store's connection string, where the browser session lives. */
  connectionString: string;
  keys: AccessTokenKeys;
  /** The route's one scope, which the operator's own token must carry. */
  scope: string;
}): (authorization: string | null) => Promise<StaffCheck> {
  return async authorization => {
    const check = await checkAccountBearer(
      authorization,
      params.scope,
      params.config,
      params.keys,
      Math.floor(Date.now() / 1000)
    );
    if (check.status === 'missing') return { status: 'missing' };
    if (check.status === 'unavailable') return { status: 'unavailable' };
    if (check.status !== 'ok') return { status: 'invalid' };
    if (!params.config.staffAccountIds?.has(check.caller.accountId)) return { status: 'not_staff' };
    const kid = bearerTokenKid(authorization);
    if (kid === null) return { status: 'invalid' };
    let stepUp;
    try {
      stepUp = await withIdentityStore(
        params.connectionString,
        params.context,
        store => readStaffStepUp(store, check.caller.grantId, kid),
        { connectionTimeoutMillis: 5_000 }
      );
    } catch {
      return { status: 'unavailable' };
    }
    if (stepUp === null || stepUp.accountId !== check.caller.accountId) {
      return { status: 'invalid' };
    }
    return {
      status: 'ok',
      accountId: check.caller.accountId,
      sessionId: check.caller.grantId,
    };
  };
}

/** The refused staff answer, exactly as both staff routes report it. */
export function staffFailure(staff: Exclude<StaffCheck, { status: 'ok' }>): Response {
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
      return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '5' });
  }
}
