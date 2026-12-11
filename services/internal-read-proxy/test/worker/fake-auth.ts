import type { Route } from '@kilocode/verify';
import { vi } from 'vitest';
import type { AuthDeps } from '../../src/auth';
/**
 * Auth dependencies that accept every Web STS token and every UTS staff token as `subject`, with
 * live eligibility at permission generation 1. `overrides` replaces whole dependencies.
 */
export function fakeAuthDeps(overrides: Partial<AuthDeps> = {}, subject = 'admin-1'): AuthDeps {
  return {
    verifier: {
      verify: vi.fn(async (_input: Request | string | null, route: Route) => {
        const now = Math.floor(Date.now() / 1000);
        if (route.issuer === 'sts') {
          return {
            ok: true as const,
            issuerKind: 'sts' as const,
            credential: 'access_token' as const,
            caller: { kind: 'service' as const, workload: 'web' },
            claims: {
              iss: 'http://localhost:8825',
              aud: 'internal-read-proxy',
              sub: 'service:web',
              client_id: 'web',
              jti: 'jti-sts',
              iat: now,
              exp: now + 300,
              env: 'development' as const,
              scope: route.scope,
            },
          };
        }
        return {
          ok: true as const,
          issuerKind: 'uts' as const,
          credential: 'access_token' as const,
          caller: {
            kind: 'user' as const,
            subject,
            clientId: 'kilo-web',
            org: null,
            sessionId: 'sid-1',
            actor: null,
          },
          claims: {
            iss: 'http://localhost:8826',
            sub: subject,
            aud: 'internal-read-proxy',
            scope: 'internal-read-proxy:staff.manage',
            client_id: 'kilo-web',
            sid: 'sid-1',
            jti: 'jti-1',
            iat: now,
            exp: now + 300,
            env: 'development' as const,
            auth_time: now - 30,
            amr: ['passkey'],
          },
        };
      }),
      warm: vi.fn(),
      checkBrowserSession: vi.fn(async () => ({ ok: true as const })),
      checkUtsTokenRecord: vi.fn(async () => ({ ok: true as const })),
      checkUtsPatRecord: vi.fn(async () => ({ ok: true as const })),
    } as unknown as AuthDeps['verifier'],
    checkWebEligibility: vi.fn(async () => ({
      ok: true as const,
      response: { status: 'eligible' as const, permissionGeneration: 1 },
    })),
    ...overrides,
  };
}
