import {
  INTERNAL_READ_PROXY_PATHS,
  InternalReadProxyMintRequestSchema,
  internalReadProxyMintBindingTarget,
  type InternalReadProxyMintBindingInput,
} from '@kilocode/sts-contracts';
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
            sid: '00000000-0000-4000-8000-000000000001',
            jti: '00000000-0000-4000-8000-000000000002',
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

/** `deps` whose UTS staff token carries the `read_proxy_mint` binding for exactly `input`. */
export function withMintBinding(
  deps: AuthDeps,
  input: InternalReadProxyMintBindingInput
): AuthDeps {
  return {
    ...deps,
    verifier: {
      ...deps.verifier,
      verify: async (credential, route, ctx) => {
        const result = await deps.verifier.verify(credential, route, ctx);
        if (!result.ok || result.credential !== 'access_token' || result.issuerKind !== 'uts') {
          return result;
        }
        return {
          ...result,
          claims: {
            ...result.claims,
            decision_binding: {
              action: 'read_proxy_mint',
              ...(await internalReadProxyMintBindingTarget(input)),
            },
          },
        };
      },
    },
  };
}

/** `withMintBinding` for a valid mint request; `deps` unchanged for every other path or body. */
export function withMintBindingFor(deps: AuthDeps, path: string, body: unknown): AuthDeps {
  if (path !== INTERNAL_READ_PROXY_PATHS.tokensMint) return deps;
  const parsed = InternalReadProxyMintRequestSchema.safeParse(body);
  return parsed.success ? withMintBinding(deps, parsed.data) : deps;
}
