import type { BundleResult, InternalReadProxyKnownService } from '@kilocode/sts-contracts';
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { createFailures, type IssuerKind, type Route, type VerifyFailure } from '@kilocode/verify';
import { vi } from 'vitest';
import type { AuthDeps } from '../../src/auth';
import { readConfig, tokenLedgerStub, type Env, type ProxyConfig } from '../../src/env';
import { handleRequest } from '../../src/index';
import type { RouteDeps } from '../../src/routes';
import { queryAuditEvents } from './audit-events';
import { fakeAuthDeps } from './fake-auth';

export const STS_BEARER = 'sts-workload-jwt-token';

type StsVerifierOptions = {
  workload: string;
  jti?: string | (() => string);
  tokenScope?: string;
  expOffsetSeconds?: number;
  credential?: 'access_token' | 'pat';
  issuerKind?: IssuerKind;
  env?: Env;
};

export function createVerifierStub(verify: AuthDeps['verifier']['verify']): AuthDeps['verifier'] {
  return {
    verify,
    warm: vi.fn(),
    checkBrowserSession: vi.fn(async () => ({ ok: true as const })),
    checkUtsTokenRecord: vi.fn(async () => ({ ok: true as const })),
    checkUtsPatRecord: vi.fn(async () => ({ ok: true as const })),
  };
}

export function createStsVerifier(options: StsVerifierOptions): AuthDeps['verifier'] {
  const { workload } = options;
  const targetEnv = options.env ?? env;
  const fallbackJti = options.jti === undefined ? crypto.randomUUID() : undefined;
  const failures = createFailures();
  const verify = vi.fn<AuthDeps['verifier']['verify']>(
    async (_input: Request | string | null, route: Route) => {
      if (options.tokenScope !== undefined && route.scope !== options.tokenScope) {
        return failures.invalidToken('scope_mismatch');
      }
      const now = Math.floor(Date.now() / 1000);
      const jti =
        (typeof options.jti === 'function' ? options.jti() : (options.jti ?? fallbackJti)) ??
        crypto.randomUUID();
      const credential = options.credential ?? 'access_token';
      if (credential === 'pat') {
        const audience = route.scope.includes(':')
          ? route.scope.slice(0, route.scope.indexOf(':'))
          : 'internal-read-proxy';
        const scope = route.scope.includes(':') ? route.scope : `${audience}:read`;
        return {
          ok: true as const,
          issuerKind: 'uts' as const,
          credential: 'pat' as const,
          pat: {
            patId: 'synthetic-pat',
            subject: `service:${workload}`,
            audience,
            scope,
            org: null,
            expiresAt: now + (options.expOffsetSeconds ?? 300),
          },
          caller: { kind: 'service' as const, workload },
        };
      }
      return {
        ok: true as const,
        issuerKind: options.issuerKind ?? 'sts',
        credential: 'access_token' as const,
        caller: { kind: 'service' as const, workload },
        claims: {
          iss: targetEnv.STS_ISSUER,
          aud: 'internal-read-proxy',
          sub: `service:${workload}`,
          client_id: workload,
          jti,
          iat: now,
          exp: now + (options.expOffsetSeconds ?? 300),
          env: 'development' as const,
          scope: options.tokenScope ?? route.scope,
        },
      };
    }
  );
  return createVerifierStub(verify);
}

function failureForStatus(status: VerifyFailure['status']): VerifyFailure {
  const failures = createFailures();
  switch (status) {
    case 400:
      return failures.invalidRequest('claims');
    case 401:
      return failures.invalidToken('identity');
    case 403:
      return failures.insufficientScope('scope_mismatch', 'synthetic:read');
    case 429:
      return failures.rateLimited(1);
    case 503:
      return failures.unavailable('feed_unavailable', 1);
  }
}

export function createFailingVerifier(status: VerifyFailure['status']): AuthDeps['verifier'] {
  const verify = vi.fn<AuthDeps['verifier']['verify']>(async () => failureForStatus(status));
  return createVerifierStub(verify);
}

type WorkloadProxyOptions = {
  fetch: typeof fetch;
  verifier: AuthDeps['verifier'];
  secrets: Record<string, string>;
  executeQuery?: NonNullable<RouteDeps['executeQuery']>;
  executeExplain?: NonNullable<RouteDeps['executeExplain']>;
  nowMs?: () => number;
  envOverrides?: Partial<Env>;
};

export async function createWorkloadProxy({
  fetch: fetchUpstream,
  verifier,
  secrets,
  executeQuery,
  executeExplain,
  nowMs,
  envOverrides,
}: WorkloadProxyOptions) {
  const bundle: BundleResult = {
    status: 'ok',
    workload: 'internal-read-proxy',
    environment: 'development',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing: [],
  };
  // The Worker test configuration provides the STS issuer and broker caller HMAC key.
  const testEnv: Env = {
    ...env,
    ...envOverrides,
    STS: {
      getBundle: vi.fn(async () => bundle),
      async mintTokens() {
        throw new Error('unexpected STS mint');
      },
    },
  };
  const authDeps = fakeAuthDeps({ verifier });
  return {
    authDeps,
    async post(path: string, body: unknown, bearer: string | null = STS_BEARER) {
      const ctx = createExecutionContext();
      const response = await handleRequest(
        new Request(`https://read-proxy.test${path}`, {
          method: 'POST',
          headers: {
            ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        }),
        testEnv,
        ctx,
        {
          authDeps: () => authDeps,
          fetch: fetchUpstream,
          ...(executeQuery === undefined ? {} : { executeQuery }),
          ...(executeExplain === undefined ? {} : { executeExplain }),
          ...(nowMs === undefined ? {} : { nowMs }),
        }
      );
      const text = await response.text();
      await waitOnExecutionContext(ctx);
      return {
        status: response.status,
        headers: response.headers,
        text,
        body: JSON.parse(text) as unknown,
      };
    },
  };
}

export function queryWorkloadAuditEvents(
  service: InternalReadProxyKnownService,
  tokenId: string,
  targetEnv: Env = env,
  config: ProxyConfig = readConfig(targetEnv)
) {
  return queryAuditEvents(targetEnv, config, service, tokenId);
}

export async function queryWorkloadRateWindowRows(
  service: InternalReadProxyKnownService,
  workload: string,
  targetEnv: Env = env,
  config: ProxyConfig = readConfig(targetEnv)
) {
  return await runInDurableObject(tokenLedgerStub(targetEnv, config, service), (_instance, state) =>
    state.storage.sql
      .exec<{ token_id: string; count: number }>(
        'SELECT token_id, count FROM token_rate_window WHERE token_id = ?',
        `workload:${workload}:${service}`
      )
      .toArray()
  );
}
