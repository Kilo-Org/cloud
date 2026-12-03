import { describe, expect, test } from '@jest/globals';
import {
  KILO_API_MOBILE_SESSION_DENY_PROCEDURES,
  KILO_API_MOBILE_SESSION_NAMESPACES,
  KILO_API_UTS_SCOPES,
  kiloApiMobileSessionAcceptsProcedure,
  UTS_SCOPE_REGISTRY,
} from '@kilocode/uts-contracts';
import { mobileRouter } from '../../../../../packages/trpc/src/mobile';
import { KILO_API_UTS_MIXED_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { kiloApiUtsProcedurePolicy } from './kilo-api-uts-procedures';

/** The mobile session scope is checked against the router the mobile client is typed by. */
type RouterInternals = { _def: { procedures: Record<string, unknown> } };
/**
 * tRPC exposes the flattened procedure table only on `_def`; this is the same router value the
 * package exports, so the table names every path a mobile client can call.
 */
const routerInternals: RouterInternals = mobileRouter as unknown as RouterInternals;
const PROCEDURES = Object.keys(routerInternals._def.procedures);
const DENIED = Object.keys(KILO_API_MOBILE_SESSION_DENY_PROCEDURES);
const MOBILE_SESSION_SCOPE = KILO_API_UTS_SCOPES.mobileSession;

function policyFor(
  paths: readonly string[],
  type: 'query' | 'mutation' = 'query',
  presented?: string
) {
  return kiloApiUtsProcedurePolicy(
    { type, calls: paths.map(path => ({ path })) },
    presented ?? null
  );
}

describe('the mobile session scope over the mobile router', () => {
  test('admits every mobile router procedure except the deny-list', () => {
    const uncovered = PROCEDURES.filter(
      path =>
        !kiloApiMobileSessionAcceptsProcedure(path) &&
        !Object.hasOwn(KILO_API_MOBILE_SESSION_DENY_PROCEDURES, path)
    ).sort();
    expect(uncovered).toEqual([]);
  });

  test('pins the router size, so a newly mounted procedure needs a review', () => {
    // The namespaces admit new procedures automatically; this pin makes that growth a visible CI
    // failure until someone reviews the new procedure against the deny-list.
    expect(PROCEDURES.length).toBe(802);
  });

  test('lists exactly the namespaces the mobile router mounts', () => {
    const mounted = [...new Set(PROCEDURES.map(path => path.split('.')[0] ?? ''))].sort();
    expect([...KILO_API_MOBILE_SESSION_NAMESPACES].sort()).toEqual(mounted);
  });

  test('denies only procedures the mobile router mounts, each with a reason', () => {
    const mounted = new Set(PROCEDURES);
    expect(DENIED.filter(path => !mounted.has(path))).toEqual([]);
    expect(
      DENIED.filter(path => (KILO_API_MOBILE_SESSION_DENY_PROCEDURES[path] ?? '') === '')
    ).toEqual([]);
    expect(DENIED.filter(path => kiloApiMobileSessionAcceptsProcedure(path))).toEqual([]);
  });

  test('accepts a batch of mobile procedures under the one scope', () => {
    expect(policyFor(['user.getMe', 'organizations.list'], 'query', MOBILE_SESSION_SCOPE)).toEqual({
      scope: MOBILE_SESSION_SCOPE,
      allowedClients: ['kilo-mobile'],
    });
  });

  test('keeps a procedure-specific token on the procedure it was minted for', () => {
    expect(policyFor(['user.getMe'], 'query', KILO_API_UTS_SCOPES.profileRead)).toEqual({
      scope: KILO_API_UTS_SCOPES.profileRead,
    });
  });

  test('refuses a deny-listed procedure and any batch that mixes it in', () => {
    expect(policyFor(['byok.list'], 'query', MOBILE_SESSION_SCOPE)).toBeUndefined();
    expect(policyFor(['user.getMe', 'byok.list'], 'query', MOBILE_SESSION_SCOPE)).toBe(
      KILO_API_UTS_MIXED_SCOPES
    );
    expect(policyFor(['webhookTriggers.create'], 'mutation', MOBILE_SESSION_SCOPE)).toBeUndefined();
    expect(policyFor(['userExports.request'], 'mutation', MOBILE_SESSION_SCOPE)).toBeUndefined();
  });

  test('registers the scope as a non-PAT, session-bound, account-only grant scope', () => {
    expect(UTS_SCOPE_REGISTRY[MOBILE_SESSION_SCOPE]).toMatchObject({
      audience: 'kilo-api',
      allowedClients: ['kilo-mobile'],
      subjects: { kind: 'any_user' },
      thirdPartySafe: false,
      stepUp: false,
      patEligible: false,
      privileged: false,
      requiresSession: true,
      requiresOrgClaim: false,
      accountOnly: true,
      delegable: false,
      issuance: 'grant',
      delegatesTo: [],
      consentText: null,
      maxLifetimeSeconds: 600,
    });
  });
});
