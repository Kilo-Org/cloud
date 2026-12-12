import type { AuditEvent } from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { Env, ProxyConfig } from '../../src/env';
import { runAdmittedQuery } from '../../src/query-execution';
import { encodeRouteOutput, type RouteRequest } from '../../src/routes';

const config: ProxyConfig = {
  environment: 'development',
  doJurisdiction: 'eu',
  stsIssuer: 'http://localhost:8825',
  webOrigin: 'http://localhost:3000',
};
const testEnv = {} as unknown as Env;
const TOKEN_ID = crypto.randomUUID();
const REQUEST_ATTRIBUTES = {
  requestSha256: 'a'.repeat(64),
  requestLength: 42,
  requestPreview: 'release.get version=v1',
  target: 'org',
};

function executorHarness(reconfirmStatus: 'ok' | 'unavailable' | 'revoked') {
  const executor = vi.fn(async () => encodeRouteOutput({ status: 'ok', durationMs: 1 }));
  const routeRequest: RouteRequest = {
    buildAuditMetadata: async () => REQUEST_ATTRIBUTES,
    connect: async () => executor,
  };
  const recordAudit = vi.fn(async (_event: AuditEvent) => undefined);
  const releaseLease = vi.fn(() => undefined);
  const confirmDispatch = vi.fn(async () => ({ status: 'ok' as const }));
  const reconfirmDispatch = vi.fn(async () => ({ status: reconfirmStatus }));
  return {
    executor,
    recordAudit,
    releaseLease,
    async run() {
      return await runAdmittedQuery({
        config,
        env: testEnv,
        deps: {},
        waitUntil: () => undefined,
        routeRequest,
        service: 'sentry',
        operation: 'release.get',
        actor: { kind: 'workload', id: 'kwf-janitor-sentry' },
        auditTokenId: TOKEN_ID,
        principal: { kind: 'workload', workload: 'kwf-janitor-sentry' },
        lease: { leaseId: crypto.randomUUID(), expiresAtMs: Date.now() + 45_000 },
        confirmDispatch,
        reconfirmDispatch,
        recordAudit,
        releaseLease,
      });
    },
  };
}

describe('runAdmittedQuery dispatch confirmation', () => {
  it('maps a reconfirmDispatch unavailable answer to an audited 503 and never executes', async () => {
    const harness = executorHarness('unavailable');
    const response = await harness.run();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
    expect(harness.executor).not.toHaveBeenCalled();
    expect(harness.releaseLease).toHaveBeenCalledTimes(1);
    expect(harness.recordAudit).toHaveBeenCalledTimes(2);
    const [admitted, failed] = harness.recordAudit.mock.calls.map(call => call[0]);
    expect(admitted?.type).toBe('ai.kilo.internal_read_proxy.query.admitted');
    expect(failed?.type).toBe('ai.kilo.internal_read_proxy.query.failed');
    expect(failed?.data.actor).toEqual({ kind: 'workload', id: 'kwf-janitor-sentry' });
    expect(failed?.data.attributes).toMatchObject({
      service: 'sentry',
      operation: 'release.get',
      tokenId: TOKEN_ID,
      resultStatus: 'unavailable',
      bytesOut: 0,
    });
  });

  it('still executes when the fallback reconfirmation answers ok', async () => {
    const harness = executorHarness('ok');
    const response = await harness.run();
    expect(response.status).toBe(200);
    expect(harness.executor).toHaveBeenCalledTimes(1);
    expect(harness.releaseLease).toHaveBeenCalledTimes(1);
    const types = harness.recordAudit.mock.calls.map(call => call[0]?.type);
    expect(types).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
  });

  it('still refuses with 401 when the fallback reconfirmation answers revoked', async () => {
    const harness = executorHarness('revoked');
    const response = await harness.run();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'unauthorized' });
    expect(harness.executor).not.toHaveBeenCalled();
    const denied = harness.recordAudit.mock.calls.map(call => call[0])[1];
    expect(denied?.type).toBe('ai.kilo.internal_read_proxy.query.denied');
    expect(denied?.data.attributes).toMatchObject({ reason: 'revoked_before_dispatch' });
  });
});
