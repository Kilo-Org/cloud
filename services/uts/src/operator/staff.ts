import type { UtsDecisionBinding } from '@kilocode/uts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import { checkAccountBearer, type AccessTokenKeys } from '../account/bearer';
import { errorFields } from '../audit/maintenance';
import { withIdentityStore, type WaitUntil } from '../db/client';
import type { UtsConfig } from '../env';
import { readStaffSession, type StaffSession } from '../keys/revoke-store';
import { jsonResponse } from '../responses';
import { staffStepUpPolicy } from '../signin/passkey/step-up-purpose';
import { BEARER_CHALLENGE, INVALID_TOKEN_CHALLENGE } from '../subjects/service-tokens';
import { browserSessionConnectionById } from '../sso-authority/prefetch';
import {
  AUTHORITY_CALL_DEADLINE_MS,
  ssoAuthorityForConnection,
  type SsoAuthority,
} from '../sso-authority/ports';

/**
 * The approving operator's credential, as the two staff routes read it: the route's own scope, the
 * staff account list, and a live browser session, plus a fresh passkey step-up on it when the
 * scope's registry entry requires one.
 */
export type StaffCheck =
  | {
      status: 'ok';
      accountId: string;
      sessionId: string;
      /** The staff token's signed approval-decision binding, when it carries one. */
      decisionBinding?: UtsDecisionBinding;
    }
  | { status: 'missing' | 'invalid' | 'not_staff' | 'step_up_required' | 'unavailable' };

/**
 * Whether a staff route re-reads a fresh passkey step-up on the operator's browser session: the
 * scope registry's own answer. The emergency key removal requires it; the credential-recovery
 * clear does not, because the Web action binds its own target-bound passkey step-up to the
 * account before it mints the operator's token.
 */
export function staffStepUpRequired(scope: string): boolean {
  return staffStepUpPolicy(scope).required;
}

/**
 * One staff admission, shared by every route that takes two credentials: the STS workload token
 * proves the admin console asked, and this proves a named staff account approved from its own live
 * browser session. It re-reads the session on the primary identity store, so a session the operator
 * ended, or a step-up that aged out where the scope requires one, is refused here even if the token
 * is still valid.
 */
export function staffAdmission(params: {
  config: UtsConfig;
  context: WaitUntil;
  /** The primary identity store's connection string, where the browser session lives. */
  connectionString: string;
  keys: AccessTokenKeys;
  /** The route's one scope, which the operator's own token must carry. */
  scope: string;
  /** Live WorkOS connection authority the session's original connection is checked against. */
  sso: SsoAuthority;
}): (authorization: string | null) => Promise<StaffCheck> {
  const { required: requireStepUp, expectedPurpose } = staffStepUpPolicy(params.scope);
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
    // Staff routes do not record a bound token's proof yet, so refuse one instead of accepting it.
    if (check.dpop !== undefined) return { status: 'unavailable' };
    if (!params.config.staffAccountIds?.has(check.caller.accountId)) return { status: 'not_staff' };

    let session: StaffSession | null = null;
    let stage: 'identity_store' | 'sso_authority' | 'staff_session' = 'identity_store';
    let ssoUnavailable = false;
    try {
      const first = await withIdentityStore(
        params.connectionString,
        params.context,
        async store => {
          stage = 'identity_store';
          const target = await store.drizzle(db =>
            browserSessionConnectionById(db, check.caller.grantId)
          );
          if (target === null) return { kind: 'session' as const, session: null };
          if (target.connection !== null) {
            return { kind: 'sso' as const, connection: target.connection };
          }
          stage = 'staff_session';
          const session = await readStaffSession(
            store,
            check.caller.grantId,
            check.caller.kid,
            null,
            expectedPurpose
          );
          return { kind: 'session' as const, session };
        },
        { connectionTimeoutMillis: 5_000 }
      );
      if (first.kind === 'session') {
        session = first.session;
      } else {
        stage = 'sso_authority';
        const connection = first.connection;
        const sessionSso = await withTimeoutSignal(AUTHORITY_CALL_DEADLINE_MS, async signal => {
          const lookup = ssoAuthorityForConnection(params.sso, connection, {
            signal,
            timeoutMs: AUTHORITY_CALL_DEADLINE_MS,
          });
          // Keep a late rejection after a timeout from surfacing as unhandled.
          lookup.catch(() => {});
          let onAbort: (() => void) | undefined;
          const aborted = new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          });
          try {
            return await Promise.race([lookup, aborted]);
          } finally {
            if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
          }
        });
        ssoUnavailable = sessionSso.kind === 'unavailable';
        stage = 'staff_session';
        session = await withIdentityStore(
          params.connectionString,
          params.context,
          async store =>
            await readStaffSession(
              store,
              check.caller.grantId,
              check.caller.kid,
              sessionSso,
              expectedPurpose
            ),
          { connectionTimeoutMillis: 5_000 }
        );
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'uts.staff.admission_failed',
          scope: params.scope,
          stage,
          ...(ssoUnavailable ? { ssoUnavailable: true } : {}),
          ...errorFields(error),
        })
      );
      return { status: 'unavailable' };
    }
    if (session === null || session.accountId !== check.caller.accountId) {
      return { status: 'invalid' };
    }
    if (requireStepUp && !session.stepUpSatisfied) return { status: 'step_up_required' };
    return {
      status: 'ok',
      accountId: check.caller.accountId,
      sessionId: check.caller.grantId,
      ...(check.caller.decisionBinding === undefined
        ? {}
        : { decisionBinding: check.caller.decisionBinding }),
    };
  };
}

/** The refused staff answer, exactly as both staff routes report it. */
export function staffFailure(staff: Exclude<StaffCheck, { status: 'ok' }>): Response {
  switch (staff.status) {
    case 'missing':
      return jsonResponse({ error: 'staff_token_required' }, 401, BEARER_CHALLENGE);
    case 'invalid':
      return jsonResponse({ error: 'invalid_staff_token' }, 401, INVALID_TOKEN_CHALLENGE);
    case 'not_staff':
      return jsonResponse({ error: 'staff_required' }, 403);
    case 'step_up_required':
      return jsonResponse({ error: 'step_up_required' }, 403);
    case 'unavailable':
      return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '5' });
  }
}
