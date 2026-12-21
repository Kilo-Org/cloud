import { internalReadProxyAuditSource, type AuditEvent } from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { ProxyConfig } from '../../src/env';
import { buildQueryAuditEvent, runAdmittedQuery } from '../../src/query-execution';
import { encodeRouteOutput } from '../../src/routes';

const config: ProxyConfig = {
  environment: 'development',
  doJurisdiction: 'eu',
  stsIssuer: 'http://localhost:8825',
  webOrigin: 'http://localhost:3000',
};
const TOKEN_ID = crypto.randomUUID();
const REQUEST_ATTRIBUTES = {
  requestSha256: 'a'.repeat(64),
  requestLength: 42,
  requestPreview: 'release.get version=v1',
  target: 'org',
};

const payload = { status: 'ok' as const, release: { version: 'v1' }, durationMs: 1 };

function executorHarness(
  recordAudit: (event: AuditEvent) => Promise<void>,
  leaseExpiresAt?: number
) {
  const executor = vi.fn(async () => encodeRouteOutput(payload));
  const releaseLease = vi.fn(async (_event: AuditEvent | null) => ({ outcomeRecorded: false }));
  return {
    executor,
    releaseLease,
    run: () =>
      runAdmittedQuery({
        config,
        service: 'sentry',
        operation: 'release.get',
        actor: { kind: 'user', id: 'admin-audit-test' },
        auditTokenId: TOKEN_ID,
        lease: { expiresAtMs: leaseExpiresAt ?? Date.now() + 45_000, admittedRecorded: true },
        dispatch: { kind: 'ready', executor, requestAttributes: REQUEST_ATTRIBUTES },
        recordAudit,
        releaseLease,
      }),
  };
}

describe('buildQueryAuditEvent', () => {
  it('builds the event source from the canonical internal-read-proxy source prefix', () => {
    const event = buildQueryAuditEvent(
      config,
      'ai.kilo.internal_read_proxy.query.executed',
      'success',
      { kind: 'user', id: 'user-1' },
      REQUEST_ATTRIBUTES
    );
    expect(event.source).toBe(internalReadProxyAuditSource(config.environment));
    expect(event.source).toBe('kilo:internal-read-proxy:development');
    expect(event.type).toBe('ai.kilo.internal_read_proxy.query.executed');
  });
});

describe('runAdmittedQuery outcome audit', () => {
  it('answers 503 instead of forbidden when the denied audit cannot be recorded', async () => {
    const response = await runAdmittedQuery({
      config,
      service: 'sentry',
      operation: 'release.get',
      actor: { kind: 'user', id: 'admin-audit-test' },
      auditTokenId: TOKEN_ID,
      lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
      dispatch: {
        kind: 'refused',
        refusal: { status: 'forbidden', reason: 'bucket_not_allowed' },
      },
      recordAudit: async () => {
        throw new Error('audit down');
      },
      releaseLease: async () => ({ outcomeRecorded: false }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
  });
  it('holds the response and lease release until fallback outcome audit completes', async () => {
    const auditStarted = Promise.withResolvers<AuditEvent>();
    const finishAudit = Promise.withResolvers<void>();
    const harness = executorHarness(async event => {
      auditStarted.resolve(event);
      await finishAudit.promise;
    });
    let responded = false;
    const pending = harness.run().then(response => {
      responded = true;
      return response;
    });
    const event = await auditStarted.promise;
    expect(responded).toBe(false);
    // Lease must not be freed with `null` before the fallback audit completes.
    expect(harness.releaseLease).toHaveBeenCalledTimes(1);
    expect(harness.releaseLease.mock.calls[0]?.[0]).toMatchObject({
      type: 'ai.kilo.internal_read_proxy.query.executed',
    });
    expect(event).toMatchObject({
      type: 'ai.kilo.internal_read_proxy.query.executed',
      data: {
        attributes: {
          service: 'sentry',
          operation: 'release.get',
          tokenId: TOKEN_ID,
          resultStatus: 'ok',
          durationMs: 1,
          bytesOut: new TextEncoder().encode(JSON.stringify(payload)).byteLength,
        },
      },
    });
    finishAudit.resolve();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(JSON.stringify(payload));
    expect(harness.releaseLease).toHaveBeenCalledTimes(2);
    expect(harness.releaseLease.mock.calls[1]?.[0]).toBeNull();
  });

  it('refuses output when lease completion reports the token is no longer live', async () => {
    const executor = vi.fn(async () => encodeRouteOutput(payload));
    const response = await runAdmittedQuery({
      config,
      service: 'sentry',
      operation: 'release.get',
      actor: { kind: 'user', id: 'admin-audit-test' },
      auditTokenId: TOKEN_ID,
      lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
      dispatch: { kind: 'ready', executor, requestAttributes: REQUEST_ATTRIBUTES },
      recordAudit: async () => undefined,
      releaseLease: async () => ({ outcomeRecorded: true, live: false }),
    });
    expect(executor).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'unauthorized' });
  });

  it('refuses output when liveness is uncertain on the fallback audit path', async () => {
    const executor = vi.fn(async () => encodeRouteOutput(payload));
    let calls = 0;
    const response = await runAdmittedQuery({
      config,
      service: 'sentry',
      operation: 'release.get',
      actor: { kind: 'user', id: 'admin-audit-test' },
      auditTokenId: TOKEN_ID,
      lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
      dispatch: { kind: 'ready', executor, requestAttributes: REQUEST_ATTRIBUTES },
      recordAudit: async () => undefined,
      releaseLease: async () => {
        calls += 1;
        if (calls === 1) throw new Error('ledger unavailable');
        return { outcomeRecorded: false, live: false };
      },
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'unauthorized' });
  });

  it('withholds the result and retains the lease when neither audit store accepts the outcome', async () => {
    const harness = executorHarness(async () => {
      throw new Error('audit unavailable');
    });
    const response = await harness.run();
    expect(harness.executor).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
    expect(harness.releaseLease).toHaveBeenCalledTimes(1);
  });

  it('audits a timeout without dispatch when insufficient lease time remains', async () => {
    const record = vi.fn(async (_event: AuditEvent) => undefined);
    const harness = executorHarness(record, Date.now());
    const response = await harness.run();
    expect(response.status).toBe(408);
    expect(await response.json()).toEqual({ status: 'timeout' });
    expect(harness.executor).not.toHaveBeenCalled();
    expect(record.mock.calls[0]?.[0]).toMatchObject({
      type: 'ai.kilo.internal_read_proxy.query.failed',
      data: { attributes: { resultStatus: 'timeout' } },
    });
    expect(harness.releaseLease).toHaveBeenCalledTimes(2);
    expect(harness.releaseLease.mock.calls[1]?.[0]).toBeNull();
  });
});
