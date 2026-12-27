import type {
  AuditEvent,
  BundleResult,
  InternalReadProxyKnownService,
} from '@kilocode/sts-contracts';
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { vi } from 'vitest';
import type { AuthDeps } from '../../src/auth';
import { readConfig, tokenLedgerStub, type Env } from '../../src/env';
import { handleRequest } from '../../src/index';
import { queryAuditEvents } from './audit-events';
import { fakeAuthDeps } from './fake-auth';

const CONFIG = readConfig(env);

export type StsOverrides = {
  workload?: string;
  jti?: string;
  expOffsetSeconds?: number;
  credential?: string;
  issuerKind?: string;
};

export type StsTestVerifier = AuthDeps['verifier'] & {
  getDefaultJti(): string;
  bindJti(jti: string): void;
};

export function createStsVerifier(overrides: StsOverrides = {}): StsTestVerifier {
  const state = { defaultJti: crypto.randomUUID() };
  const verify = vi.fn(async (_input: string, route: { scope: string }) => {
    const now = Math.floor(Date.now() / 1000);
    return {
      ok: true as const,
      issuerKind: overrides.issuerKind ?? 'sts',
      credential: overrides.credential ?? 'access_token',
      caller: { kind: 'service' as const, workload: overrides.workload ?? 'kwf-scanner' },
      claims: {
        iss: 'https://sts.example.test',
        aud: 'internal-read-proxy',
        sub: `service:${overrides.workload ?? 'kwf-scanner'}`,
        client_id: overrides.workload ?? 'kwf-scanner',
        jti: overrides.jti ?? state.defaultJti,
        iat: now,
        exp: now + (overrides.expOffsetSeconds ?? 300),
        env: 'development' as const,
        scope: route.scope,
      },
    };
  });
  return {
    verify,
    warm: vi.fn(),
    checkBrowserSession: vi.fn(async () => ({ ok: true as const })),
    checkUtsTokenRecord: vi.fn(async () => ({ ok: true as const })),
    checkUtsPatRecord: vi.fn(async () => ({ ok: true as const })),
    getDefaultJti: () => state.defaultJti,
    bindJti: (jti: string) => {
      state.defaultJti = jti;
    },
  } as unknown as StsTestVerifier;
}

export function createFailingVerifier(status: number): AuthDeps['verifier'] {
  const verify = vi.fn(async () => ({ ok: false as const, status, reason: 'verifier_refusal' }));
  return {
    verify,
    warm: vi.fn(),
    checkBrowserSession: vi.fn(async () => ({ ok: true as const })),
    checkUtsTokenRecord: vi.fn(async () => ({ ok: true as const })),
  } as unknown as AuthDeps['verifier'];
}

export function createSecretBundle(secrets: Record<string, string>): BundleResult {
  return {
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
}

export type WorkloadProxyOptions = {
  secrets: Record<string, string>;
  bearer?: string;
  nowMs?: () => number;
  envOverrides?: Partial<Env>;
};

export async function createWorkloadProxy(
  fetchUpstream: typeof fetch,
  verifier: AuthDeps['verifier'],
  options: WorkloadProxyOptions
) {
  const jti = crypto.randomUUID();
  const stsVerifier = verifier as Partial<StsTestVerifier>;
  if (typeof stsVerifier.bindJti === 'function') {
    stsVerifier.bindJti(jti);
  }
  const bundle = createSecretBundle(options.secrets);
  const testEnv: Env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    ...options.envOverrides,
    DB_REPLICA: {
      // Assembled at run time so secret scanners do not treat the synthetic URI as a credential.
      connectionString: [
        'postgres://',
        'synthetic',
        ':',
        'synthetic@',
        'db.example.test:5432/synthetic',
      ].join(''),
    } as Env['DB_REPLICA'],
    STS: {
      getBundle: vi.fn(async () => bundle),
      async mintTokens() {
        throw new Error('unexpected STS mint');
      },
    },
  };
  const authDeps = fakeAuthDeps({ verifier });
  const executeExplain = vi.fn(async () => ({
    status: 'ok' as const,
    plan: [{ Plan: { 'Node Type': 'Index Scan' } }],
    durationMs: 3,
  }));
  const executeQuery = vi.fn(async () => ({
    status: 'ok' as const,
    columns: [],
    rows: [],
    rowCount: 0,
    truncated: false,
    durationMs: 1,
  }));
  return {
    authDeps,
    executeExplain,
    executeQuery,
    jti,
    async post(
      path: string,
      body: unknown,
      bearer: string | null = options.bearer ?? 'sts-workload-jwt-token'
    ) {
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
          executeExplain,
          executeQuery,
          ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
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
    queryAuditEvents(
      service: InternalReadProxyKnownService,
      tokenId: string = jti
    ): Promise<AuditEvent[]> {
      return queryAuditEvents(env, CONFIG, service, tokenId);
    },
    async queryRateWindowRows(service: InternalReadProxyKnownService, tokenId: string) {
      return await runInDurableObject(tokenLedgerStub(env, CONFIG, service), (_instance, state) =>
        state.storage.sql
          .exec<{ token_id: string; count: number }>(
            'SELECT token_id, count FROM token_rate_window WHERE token_id = ?',
            tokenId
          )
          .toArray()
      );
    },
  };
}
