import { Buffer } from 'node:buffer';
import {
  INTERNAL_READ_PROXY_PATHS,
  internalReadProxyAuditSource,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  computeDbWireBudgets,
  DB_CONNECT_TIMEOUT_MS,
  DB_MAX_HARD_BUDGET_MS,
  DB_TEARDOWN_BUDGET_MS,
  type ExecuteQueryOptions,
  executeReadOnlyExplain,
  executeReadOnlyQuery,
  executeReadOnlyQueryEncoded,
  INTERNAL_QUERY_COLUMN_COUNT,
  MAX_EXPLAIN_WIRE_BYTES_IN,
  MAX_QUERY_WIRE_BUDGET_BYTES,
  MAX_QUERY_WIRE_BYTES_IN,
  MAX_WIRE_BEFORE_OVERSIZE_ABORT,
  serializeCell,
} from '../../src/db/query';
import type { ProxyConfig } from '../../src/env';
import { buildQueryAuditEvent, runAdmittedQuery } from '../../src/query-execution';
import { encodeRouteOutput, findRoute } from '../../src/routes';
import { runWithTraceContext, type TraceContext } from '../../src/trace';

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
  const releaseLease = vi.fn(
    async (
      _event: AuditEvent | null,
      _options?: { retainLease?: boolean }
    ): Promise<{ outcomeRecorded: boolean; live?: boolean }> => ({
      outcomeRecorded: false,
    })
  );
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

describe('serializeCell', () => {
  it('serializes binary cells to PostgreSQL hex text without leaking backing-buffer bytes', () => {
    expect(serializeCell(new Uint8Array(0))).toBe('\\x');
    expect(serializeCell(Buffer.alloc(0))).toBe('\\x');

    const allBytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const expectedAll = `\\x${Array.from(allBytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
    expect(serializeCell(allBytes)).toBe(expectedAll);
    expect(serializeCell(Buffer.from(allBytes))).toBe(expectedAll);

    const backing = Uint8Array.from([0xaa, 0xbb, 0x00, 0xff, 0x11, 0x22, 0x33]);
    const slice = backing.subarray(2, 5);
    expect(serializeCell(slice)).toBe('\\x00ff11');

    const large = Buffer.alloc(1024 * 1024, 0xab);
    const serialized = serializeCell(large);
    expect(typeof serialized).toBe('string');
    expect(serialized).toBe(`\\x${'ab'.repeat(1024 * 1024)}`);
  });

  it('encodes Uint8Array views without per-byte indexed reads', () => {
    const backing = Uint8Array.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);
    let indexedReads = 0;
    const view = new Proxy(backing, {
      get(target, property) {
        if (typeof property === 'string' && /^\d+$/.test(property)) indexedReads += 1;
        return Reflect.get(target, property, target);
      },
    });

    expect(serializeCell(view)).toBe('\\x00017f80feff');
    expect(indexedReads).toBe(0);
  });

  it('preserves non-binary cell values', () => {
    expect(serializeCell(null)).toBeNull();
    expect(serializeCell(undefined)).toBeNull();
    expect(serializeCell(123n)).toBe('123');
    expect(serializeCell(new Date('2026-01-02T03:04:05.000Z'))).toBe('2026-01-02T03:04:05.000Z');
    expect(serializeCell(42)).toBe(42);
    expect(serializeCell('text')).toBe('text');
    const obj = { a: 1 };
    expect(serializeCell(obj)).toBe(obj);
  });
});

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
  it('defers lease deletion until deferred cleanup settles after durable outcome audit', async () => {
    const cleanup = Promise.withResolvers<void>();
    const waitUntilPromises: Promise<unknown>[] = [];
    const order: string[] = [];
    const releaseLease = vi.fn(
      async (event: AuditEvent | null, options?: { retainLease?: boolean }) => {
        order.push(
          event === null ? `release-null:${options?.retainLease === true}` : 'release-event'
        );
        return { outcomeRecorded: event !== null, live: true };
      }
    );
    void cleanup.promise.then(() => order.push('cleanup-settled'));
    const executor = vi.fn(async () => ({
      ...encodeRouteOutput(payload),
      cleanup: cleanup.promise,
    }));
    const response = await runAdmittedQuery({
      config,
      service: 'sentry',
      operation: 'release.get',
      actor: { kind: 'user', id: 'admin-audit-test' },
      auditTokenId: TOKEN_ID,
      lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
      dispatch: { kind: 'ready', executor, requestAttributes: REQUEST_ATTRIBUTES },
      recordAudit: async () => undefined,
      releaseLease,
      waitUntil: promise => {
        waitUntilPromises.push(promise);
      },
    });
    expect(response.status).toBe(200);
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(releaseLease.mock.calls[0]?.[1]).toEqual({ retainLease: true });
    expect(waitUntilPromises).toHaveLength(1);
    expect(order).toEqual(['release-event']);
    cleanup.resolve();
    await waitUntilPromises[0];
    expect(order).toEqual(['release-event', 'cleanup-settled', 'release-null:false']);
    expect(releaseLease).toHaveBeenCalledTimes(2);
    expect(releaseLease.mock.calls[1]?.[1]).toBeUndefined();
  });

  it('retains the lease on fallback audit and re-checks liveness before deferred cleanup', async () => {
    const cleanup = Promise.withResolvers<void>();
    const waitUntilPromises: Promise<unknown>[] = [];
    const releaseLease = vi.fn(
      async (event: AuditEvent | null, options?: { retainLease?: boolean }) => {
        if (options?.retainLease === true && event !== null) {
          throw new Error('ledger temporarily unavailable');
        }
        return { outcomeRecorded: false, live: true };
      }
    );
    const recordAudit = vi.fn(async (_event: AuditEvent) => undefined);
    const response = await runAdmittedQuery({
      config,
      service: 'sentry',
      operation: 'release.get',
      actor: { kind: 'user', id: 'admin-audit-test' },
      auditTokenId: TOKEN_ID,
      lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
      dispatch: {
        kind: 'ready',
        executor: async () => ({ ...encodeRouteOutput(payload), cleanup: cleanup.promise }),
        requestAttributes: REQUEST_ATTRIBUTES,
      },
      recordAudit,
      releaseLease,
      waitUntil: promise => {
        waitUntilPromises.push(promise);
      },
    });
    expect(response.status).toBe(200);
    expect(recordAudit).toHaveBeenCalledTimes(1);
    expect(releaseLease).toHaveBeenCalledTimes(2);
    expect(releaseLease.mock.calls[0]?.[1]).toEqual({ retainLease: true });
    expect(releaseLease.mock.calls[1]?.[0]).toBeNull();
    expect(releaseLease.mock.calls[1]?.[1]).toEqual({ retainLease: true });
    expect(waitUntilPromises).toHaveLength(1);
    cleanup.resolve();
    await waitUntilPromises[0];
    expect(releaseLease).toHaveBeenCalledTimes(3);
    expect(releaseLease.mock.calls[2]?.[0]).toBeNull();
    expect(releaseLease.mock.calls[2]?.[1]).toBeUndefined();
  });

  it('still releases the retained lease after cleanup when liveness refuses delivery', async () => {
    const cleanup = Promise.withResolvers<void>();
    const waitUntilPromises: Promise<unknown>[] = [];
    const releaseLease = vi.fn(async (event: AuditEvent | null) => ({
      outcomeRecorded: event !== null,
      live: event === null,
    }));
    const response = await runAdmittedQuery({
      config,
      service: 'sentry',
      operation: 'release.get',
      actor: { kind: 'user', id: 'admin-audit-test' },
      auditTokenId: TOKEN_ID,
      lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
      dispatch: {
        kind: 'ready',
        executor: async () => ({ ...encodeRouteOutput(payload), cleanup: cleanup.promise }),
        requestAttributes: REQUEST_ATTRIBUTES,
      },
      recordAudit: async () => undefined,
      releaseLease,
      waitUntil: promise => {
        waitUntilPromises.push(promise);
      },
    });
    expect(response.status).toBe(401);
    expect(releaseLease).toHaveBeenCalledTimes(1);
    cleanup.resolve();
    await waitUntilPromises[0];
    expect(releaseLease).toHaveBeenCalledTimes(2);
    expect(releaseLease.mock.calls[1]?.[0]).toBeNull();
  });

  it('retains the lease on double audit failure without calling releaseLease(null)', async () => {
    const cleanup = Promise.withResolvers<void>();
    const waitUntilPromises: Promise<unknown>[] = [];
    const releaseLease = vi.fn(
      async (_event: AuditEvent | null, _options?: { retainLease?: boolean }) => {
        throw new Error('ledger unavailable');
      }
    );
    const response = await runAdmittedQuery({
      config,
      service: 'sentry',
      operation: 'release.get',
      actor: { kind: 'user', id: 'admin-audit-test' },
      auditTokenId: TOKEN_ID,
      lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
      dispatch: {
        kind: 'ready',
        executor: async () => ({ ...encodeRouteOutput(payload), cleanup: cleanup.promise }),
        requestAttributes: REQUEST_ATTRIBUTES,
      },
      recordAudit: async () => {
        throw new Error('audit unavailable');
      },
      releaseLease,
      waitUntil: promise => {
        waitUntilPromises.push(promise);
      },
    });
    expect(response.status).toBe(503);
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(releaseLease.mock.calls[0]?.[1]).toEqual({ retainLease: true });
    expect(waitUntilPromises).toHaveLength(1);
    cleanup.resolve();
    await waitUntilPromises[0];
    expect(releaseLease).toHaveBeenCalledTimes(1);
  });

  it('keeps the single-argument release path when no deferred cleanup is present', async () => {
    const harness = executorHarness(async () => undefined);
    harness.releaseLease.mockResolvedValueOnce({ outcomeRecorded: true, live: true });
    const response = await harness.run();
    expect(response.status).toBe(200);
    expect(harness.releaseLease).toHaveBeenCalledTimes(1);
    expect(harness.releaseLease.mock.calls[0]).toHaveLength(1);
  });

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

  it.each([200, 403])('answers %i by the authority re-check after execution', async status => {
    const order: string[] = [];
    const response = await runAdmittedQuery({
      config,
      service: 'sentry',
      operation: 'release.get',
      actor: { kind: 'user', id: 'admin-audit-test' },
      auditTokenId: TOKEN_ID,
      lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
      dispatch: {
        kind: 'ready',
        executor: async () => {
          order.push('execute');
          return encodeRouteOutput(payload);
        },
        requestAttributes: REQUEST_ATTRIBUTES,
      },
      recordAudit: async () => undefined,
      releaseLease: async () => ({ outcomeRecorded: true, live: true }),
      reverifyAuthority: async () => {
        order.push('reverify');
        return status === 200
          ? { ok: true }
          : { ok: false, refuse: async () => Response.json({ status: 'forbidden' }, { status }) };
      },
    });
    expect(order).toEqual(['execute', 'reverify']);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(status === 200 ? payload : { status: 'forbidden' });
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

  it('logs one bounded structured record with trace correlation when the executor throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const traceContext: TraceContext = {
        traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
        traceId: '0123456789abcdef0123456789abcdef',
      };
      const record = vi.fn(async (_event: AuditEvent) => undefined);
      const secretMessage = 'secret-message-should-not-leak';
      const executor = vi.fn(async (): Promise<never> => {
        throw new TypeError(secretMessage);
      });
      const response = await runWithTraceContext(traceContext, () =>
        runAdmittedQuery({
          config,
          service: 'sentry',
          operation: 'release.get',
          actor: { kind: 'user', id: 'admin-audit-test' },
          auditTokenId: TOKEN_ID,
          lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
          dispatch: { kind: 'ready', executor, requestAttributes: REQUEST_ATTRIBUTES },
          recordAudit: record,
          releaseLease: async () => ({ outcomeRecorded: false }),
        })
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('30');
      expect(await response.json()).toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const rawLog = errorSpy.mock.calls[0]?.[0];
      expect(typeof rawLog).toBe('string');
      expect(rawLog).not.toContain(secretMessage);
      expect(rawLog).not.toContain(TOKEN_ID);
      expect(rawLog).not.toContain('stack');
      const log = JSON.parse(rawLog as string);
      expect(log).toEqual({
        event: 'irp.query.execution_failed',
        service: 'sentry',
        operation: 'release.get',
        error: 'TypeError',
        traceId: traceContext.traceId,
      });
      const auditEvent = record.mock.calls[0]?.[0];
      expect(auditEvent).toMatchObject({
        type: 'ai.kilo.internal_read_proxy.query.failed',
        data: {
          attributes: {
            resultStatus: 'unavailable',
            bytesOut: new TextEncoder().encode(
              JSON.stringify({ status: 'unavailable', retryAfterSeconds: 30 })
            ).byteLength,
          },
        },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([
    ['unsafe error name', new Error('secret-thrown-value'), 'Error'],
    ['non-Error thrown value', 'secret-thrown-value', 'Error'],
  ])(
    'collapses %s to a bounded error class without leaking the thrown value',
    async (_, thrown, expected) => {
      if (thrown instanceof Error) thrown.name = 'bad name!secret-thrown-value';
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const executor = vi.fn(async (): Promise<never> => {
          throw thrown;
        });
        const response = await runAdmittedQuery({
          config,
          service: 'sentry',
          operation: 'release.get',
          actor: { kind: 'user', id: 'admin-audit-test' },
          auditTokenId: TOKEN_ID,
          lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
          dispatch: { kind: 'ready', executor, requestAttributes: REQUEST_ATTRIBUTES },
          recordAudit: async () => undefined,
          releaseLease: async () => ({ outcomeRecorded: false }),
        });
        expect(response.status).toBe(503);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        const rawLog = errorSpy.mock.calls[0]?.[0] as string;
        expect(rawLog).not.toContain('secret-thrown-value');
        const log = JSON.parse(rawLog);
        expect(log).toEqual({
          event: 'irp.query.execution_failed',
          service: 'sentry',
          operation: 'release.get',
          error: expected,
        });
        expect(log).not.toHaveProperty('traceId');
      } finally {
        errorSpy.mockRestore();
      }
    }
  );

  it('does not emit execution_failed on success or pre-dispatch timeout', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const successHarness = executorHarness(async () => undefined);
      const successResponse = await successHarness.run();
      expect(successResponse.status).toBe(200);
      const timeoutHarness = executorHarness(async () => undefined, Date.now());
      const timeoutResponse = await timeoutHarness.run();
      expect(timeoutResponse.status).toBe(408);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

type FakeField = { name: string; dataTypeID: number };
type FakeRowSpec = { values: unknown[]; hasMore?: boolean };

async function withFakePg<T>(
  userFields: FakeField[],
  rowSpecs: FakeRowSpec[],
  run: () => Promise<T>
): Promise<T> {
  const origClient = pg.Client;
  const allFields = [
    ...userFields,
    { name: '_irp_rn', dataTypeID: 23 },
    { name: '_irp_ln', dataTypeID: 23 },
    { name: '_irp_cm', dataTypeID: 20 },
    { name: '_irp_mr', dataTypeID: 16 },
  ];
  class FakeClient {
    on() {
      return this;
    }
    async connect() {
      return undefined;
    }
    async end() {
      return undefined;
    }
    query(...args: unknown[]) {
      const query = args[0];
      if (query instanceof pg.Query) {
        for (let idx = 0; idx < rowSpecs.length; idx += 1) {
          const spec = rowSpecs[idx];
          query.emit('row', [...spec.values, idx + 1, 0, 0, spec.hasMore ?? false], {
            fields: allFields,
          });
        }
        query.emit('end', { fields: allFields });
      }
      return Promise.resolve({ rows: [], fields: [] });
    }
  }
  pg.Client = FakeClient as unknown as typeof pg.Client;
  try {
    return await run();
  } finally {
    pg.Client = origClient;
  }
}

function forbidPgClientConstruction(): { constructions: () => number; restore: () => void } {
  const origClient = pg.Client;
  let constructions = 0;
  class ForbiddenClient {
    constructor() {
      constructions += 1;
      throw new Error('pg.Client must not be constructed');
    }
  }
  pg.Client = ForbiddenClient as unknown as typeof pg.Client;
  return {
    constructions: () => constructions,
    restore: () => {
      pg.Client = origClient;
    },
  };
}

describe('shared query and explain request preparation', () => {
  const connectionString = 'postgres://localhost/db';

  it('returns invalid_request before connecting when SQL is rejected', async () => {
    const guard = forbidPgClientConstruction();
    try {
      const query = await executeReadOnlyQuery(connectionString, {
        sql: 'SELECT 1; SELECT 2',
      });
      const explain = await executeReadOnlyExplain(connectionString, {
        sql: 'SELECT 1; SELECT 2',
      });
      expect(query).toEqual({ status: 'invalid_request', message: expect.any(String) });
      expect(explain).toEqual({ status: 'invalid_request', message: expect.any(String) });
      expect(guard.constructions()).toBe(0);
    } finally {
      guard.restore();
    }
  });

  it('times out before connecting when hardDeadlineMs has expired', async () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const guard = forbidPgClientConstruction();
    try {
      const options = { hardDeadlineMs: now - 1 };
      const query = await executeReadOnlyQuery(connectionString, { sql: 'SELECT 1' }, options);
      const explain = await executeReadOnlyExplain(connectionString, { sql: 'SELECT 1' }, options);
      expect(query).toEqual({ status: 'timeout' });
      expect(explain).toEqual({ status: 'timeout' });
      expect(guard.constructions()).toBe(0);
    } finally {
      guard.restore();
      vi.restoreAllMocks();
    }
  });
});

function installFakeExplainPg(
  options: {
    rollback?: () => Promise<unknown>;
    end?: () => Promise<unknown>;
    stream?: {
      destroy: () => void;
      on?: (event: string, listener: (chunk: Uint8Array) => void) => void;
    };
    beforeExplain?: (emitData: (chunk: Uint8Array) => void) => void;
  } = {}
) {
  const origClient = pg.Client;
  const events: string[] = [];
  const dataListeners: Array<(chunk: Uint8Array) => void> = [];
  const emitData = (chunk: Uint8Array): void => {
    for (const listener of dataListeners) listener(chunk);
  };
  const stream =
    options.stream === undefined
      ? undefined
      : {
          destroy: options.stream.destroy,
          on: (event: string, listener: (chunk: Uint8Array) => void) => {
            options.stream?.on?.(event, listener);
            if (event === 'data') dataListeners.push(listener);
          },
        };
  class FakeClient {
    connection = stream === undefined ? undefined : { stream };
    on() {
      return this;
    }
    async connect() {
      events.push('connect');
    }
    end() {
      events.push('end');
      return options.end?.() ?? Promise.resolve();
    }
    query(...args: unknown[]) {
      const first = args[0];
      if (typeof first === 'string' && first.startsWith('BEGIN')) {
        events.push('begin');
        return Promise.resolve({ rows: [], fields: [] });
      }
      if (first === 'ROLLBACK') {
        events.push('rollback');
        return options.rollback?.() ?? Promise.resolve();
      }
      events.push('explain');
      options.beforeExplain?.(emitData);
      return Promise.resolve({ rows: [{ 'QUERY PLAN': [] }], fields: [] });
    }
  }
  pg.Client = FakeClient as unknown as typeof pg.Client;
  return {
    events,
    emitData,
    restore: () => {
      pg.Client = origClient;
    },
  };
}

describe('deferred post-query teardown', () => {
  const connectionString = 'postgres://localhost/db';
  const preNormalized = { ok: true as const, sql: 'SELECT 1' };

  it('dispatches ROLLBACK synchronously and returns before deferred teardown settles', async () => {
    const rollback = Promise.withResolvers<void>();
    const end = Promise.withResolvers<void>();
    const harness = installFakeExplainPg({
      rollback: () => rollback.promise,
      end: () => end.promise,
    });
    const waitUntilPromises: Promise<unknown>[] = [];
    let cleanup: Promise<void> | undefined;
    try {
      const resultPromise = executeReadOnlyExplain(
        connectionString,
        { sql: 'SELECT 1' },
        {
          preNormalized,
          waitUntil: promise => {
            waitUntilPromises.push(promise);
          },
          onCleanup: promise => {
            cleanup = promise;
          },
        }
      );
      const race = await Promise.race([
        resultPromise.then(value => ({ kind: 'result' as const, value })),
        new Promise<{ kind: 'pending' }>(resolve =>
          setTimeout(() => resolve({ kind: 'pending' }), 25)
        ),
      ]);
      expect(race.kind).toBe('result');
      if (race.kind !== 'result') return;
      expect(race.value.status).toBe('ok');
      expect(harness.events).toEqual(['connect', 'begin', 'explain', 'rollback']);
      expect(waitUntilPromises).toHaveLength(1);
      expect(cleanup).toBe(waitUntilPromises[0]);
      rollback.resolve();
      for (let i = 0; i < 20 && !harness.events.includes('end'); i += 1) {
        await Promise.resolve();
      }
      expect(harness.events).toEqual(['connect', 'begin', 'explain', 'rollback', 'end']);
      end.resolve();
      await cleanup;
    } finally {
      harness.restore();
    }
  });

  it('awaits teardown before returning when waitUntil is omitted', async () => {
    const rollback = Promise.withResolvers<void>();
    const end = Promise.withResolvers<void>();
    const harness = installFakeExplainPg({
      rollback: () => rollback.promise,
      end: () => end.promise,
    });
    let resolved = false;
    try {
      const resultPromise = executeReadOnlyExplain(
        connectionString,
        { sql: 'SELECT 1' },
        { preNormalized }
      ).then(result => {
        resolved = true;
        return result;
      });
      for (let i = 0; i < 20 && !harness.events.includes('rollback'); i += 1) {
        await Promise.resolve();
      }
      expect(harness.events).toEqual(['connect', 'begin', 'explain', 'rollback']);
      expect(resolved).toBe(false);
      rollback.resolve();
      for (let i = 0; i < 20 && !harness.events.includes('end'); i += 1) {
        await Promise.resolve();
      }
      expect(harness.events).toEqual(['connect', 'begin', 'explain', 'rollback', 'end']);
      expect(resolved).toBe(false);
      end.resolve();
      expect((await resultPromise).status).toBe('ok');
    } finally {
      harness.restore();
    }
  });

  it('aborts a hung client.end() after DB_TEARDOWN_BUDGET_MS and clears timers', async () => {
    vi.useFakeTimers();
    const destroyed = vi.fn();
    const harness = installFakeExplainPg({
      end: () => new Promise<void>(() => undefined),
      stream: { destroy: destroyed },
    });
    let cleanup: Promise<void> | undefined;
    try {
      const result = await executeReadOnlyExplain(
        connectionString,
        { sql: 'SELECT 1', timeoutMs: 1_000 },
        {
          preNormalized,
          waitUntil: () => undefined,
          onCleanup: promise => {
            cleanup = promise;
          },
        }
      );
      expect(result.status).toBe('ok');
      expect(cleanup).toBeDefined();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(DB_TEARDOWN_BUDGET_MS - 1);
      expect(destroyed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await cleanup;
      expect(destroyed).toHaveBeenCalledTimes(1);
    } finally {
      harness.restore();
      vi.useRealTimers();
    }
  });

  it('skips ROLLBACK when the shared wire limit has tripped', async () => {
    const destroyed = vi.fn();
    const harness = installFakeExplainPg({
      stream: { destroy: destroyed },
      beforeExplain: emitData => emitData(new Uint8Array(MAX_EXPLAIN_WIRE_BYTES_IN + 1)),
    });
    let cleanup: Promise<void> | undefined;
    try {
      const result = await executeReadOnlyExplain(
        connectionString,
        { sql: 'SELECT 1' },
        {
          preNormalized,
          waitUntil: () => undefined,
          onCleanup: promise => {
            cleanup = promise;
          },
        }
      );
      expect(result.status).toBe('ok');
      await cleanup;
      expect(harness.events).toEqual(['connect', 'begin', 'explain', 'end']);
      expect(destroyed).toHaveBeenCalledTimes(1);
    } finally {
      harness.restore();
    }
  });

  it('holds lease release until deferred cleanup settles when the DB route fails after teardown starts', async () => {
    const cleanup = Promise.withResolvers<void>();
    const order: string[] = [];
    const waitUntilPromises: Promise<unknown>[] = [];
    void cleanup.promise.then(() => order.push('cleanup-settled'));
    const route = findRoute(INTERNAL_READ_PROXY_PATHS.dbQuery);
    expect(route).toBeDefined();
    const request = route?.parse({ sql: 'SELECT 1' });
    expect(request).not.toBeNull();
    if (request === null || request === undefined) return;
    const executor = await request.connect(
      { DB_REPLICA: { connectionString } } as never,
      {
        executeQuery: async (
          _connectionString: string,
          _body: Parameters<typeof executeReadOnlyQuery>[1],
          options?: ExecuteQueryOptions
        ) => {
          options?.waitUntil?.(cleanup.promise);
          options?.onCleanup?.(cleanup.promise);
          throw new Error('post-query encoding failed');
        },
      },
      promise => {
        waitUntilPromises.push(promise);
      },
      { kind: 'workload', workload: 'test' }
    );
    expect(typeof executor).toBe('function');
    if (typeof executor !== 'function') return;
    const releaseLease = vi.fn(async (event: AuditEvent | null) => {
      order.push(event === null ? 'release-null' : 'release-event');
      return { outcomeRecorded: event !== null, live: true };
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const responsePromise = runAdmittedQuery({
        config,
        service: 'db',
        operation: 'query',
        actor: { kind: 'user', id: 'admin-audit-test' },
        auditTokenId: TOKEN_ID,
        lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
        dispatch: {
          kind: 'ready',
          executor,
          requestAttributes: { requestSha256: 'a'.repeat(64), requestLength: 8 },
        },
        recordAudit: async () => undefined,
        releaseLease,
        waitUntil: promise => {
          waitUntilPromises.push(promise);
        },
      });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(order).toEqual([]);
      cleanup.resolve();
      const response = await responsePromise;
      expect(response.status).toBe(503);
      expect(order).toEqual(['cleanup-settled', 'release-event']);
      expect(waitUntilPromises).toEqual([cleanup.promise]);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('does not invoke onCleanup or waitUntil on pre-connect rejection', async () => {
    const guard = forbidPgClientConstruction();
    const waitUntil = vi.fn();
    const onCleanup = vi.fn();
    try {
      const rejected = await executeReadOnlyQuery(
        connectionString,
        { sql: 'SELECT 1; SELECT 2' },
        { waitUntil, onCleanup }
      );
      const expired = await executeReadOnlyExplain(
        connectionString,
        { sql: 'SELECT 1' },
        { waitUntil, onCleanup, hardDeadlineMs: Date.now() - 1 }
      );
      expect(rejected.status).toBe('invalid_request');
      expect(expired.status).toBe('timeout');
      expect(waitUntil).not.toHaveBeenCalled();
      expect(onCleanup).not.toHaveBeenCalled();
    } finally {
      guard.restore();
    }
  });
});

describe('executeReadOnlyQueryEncoded byte-identical streaming assembly', () => {
  const fields: FakeField[] = [
    { name: 'id', dataTypeID: 23 },
    { name: 'txt', dataTypeID: 25 },
  ];
  const input = { sql: 'SELECT id, txt FROM t' };
  const preNormalized = { ok: true as const, sql: 'SELECT id, txt FROM t' };

  const cases: Array<{ name: string; rows: FakeRowSpec[] }> = [
    { name: '0-row', rows: [] },
    { name: '1-row', rows: [{ values: [1, 'hello'] }] },
    {
      name: 'multi-row with multi-byte UTF-8 and escaped strings',
      rows: [
        { values: [1, 'é 🚀'] },
        { values: [2, 'quote " backslash \\ newline \n tab \t ctrl \u0001'] },
        { values: [3, 'plain'] },
      ],
    },
    {
      name: 'truncated multi-row',
      rows: [
        { values: [1, 'first'] },
        { values: [2, 'second'] },
        { values: [3, 'lookahead'], hasMore: true },
      ],
    },
    {
      name: 'cap-truncated multi-row',
      rows: [
        { values: [1, 'a'.repeat(600_000)] },
        { values: [2, 'b'.repeat(600_000)] },
        { values: [3, 'c'.repeat(600_000)] },
        { values: [4, 'd'.repeat(600_000)] },
      ],
    },
  ];

  for (const testCase of cases) {
    it(`matches non-encoded output and cap decisions for ${testCase.name}`, async () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      try {
        const plain = await withFakePg(fields, testCase.rows, () =>
          executeReadOnlyQuery('postgres://u:p@localhost/db', input, { preNormalized })
        );
        const encoded = await withFakePg(fields, testCase.rows, () =>
          executeReadOnlyQueryEncoded('postgres://u:p@localhost/db', input, { preNormalized })
        );
        expect(encoded.result.status).toBe('ok');
        expect(plain.status).toBe('ok');
        if (encoded.result.status !== 'ok' || plain.status !== 'ok') return;
        expect(encoded.preEncodedBody).toBeDefined();
        expect(encoded.result.rows).toEqual([]);
        expect(encoded.result.rowCount).toBe(plain.rowCount);
        expect(encoded.result.truncated).toBe(plain.truncated);
        expect(encoded.result.columns).toEqual(plain.columns);
        expect(encoded.result.durationMs).toBe(plain.durationMs);
        const expected = JSON.stringify({ ...plain, durationMs: encoded.result.durationMs });
        expect(new TextDecoder().decode(encoded.preEncodedBody)).toBe(expected);
        expect(encoded.preEncodedBody).toEqual(new TextEncoder().encode(expected));
      } finally {
        vi.restoreAllMocks();
      }
    });
  }

  it('returns response_too_large identically for an oversized first row', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const oversizedRows: FakeRowSpec[] = [{ values: [1, 'x'.repeat(2_100_000)] }];
      const plain = await withFakePg(fields, oversizedRows, () =>
        executeReadOnlyQuery('postgres://u:p@localhost/db', input, { preNormalized })
      );
      const encoded = await withFakePg(fields, oversizedRows, () =>
        executeReadOnlyQueryEncoded('postgres://u:p@localhost/db', input, { preNormalized })
      );
      expect(plain).toEqual({ status: 'response_too_large' });
      expect(encoded.result).toEqual({ status: 'response_too_large' });
      expect(encoded.preEncodedBody).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('UTF-8 encodes every column and row fragment once without rescanning strings', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const scanMarker = '__KWF_UTF8_SCAN__';
    const scanFields: FakeField[] = [
      { name: 'id', dataTypeID: 23 },
      { name: `txt_${scanMarker}`, dataTypeID: 25 },
    ];
    const rowCount = 40;
    const rows: FakeRowSpec[] = Array.from({ length: rowCount }, (_, idx) => ({
      values: [idx, `${scanMarker} é🚀 "${'x'.repeat(1000)}"\n`],
    }));
    const origEncode = TextEncoder.prototype.encode;
    const origCharCodeAt = String.prototype.charCodeAt;
    let encodeCalls = 0;
    let maxEncodeInputLength = 0;
    let charCodeAtCalls = 0;
    TextEncoder.prototype.encode = function countedEncode(this: TextEncoder, value?: string) {
      encodeCalls += 1;
      maxEncodeInputLength = Math.max(maxEncodeInputLength, value?.length ?? 0);
      return origEncode.call(this, value);
    } as typeof TextEncoder.prototype.encode;
    String.prototype.charCodeAt = function countedCharCodeAt(this: string, index: number) {
      if (this.includes(scanMarker)) {
        charCodeAtCalls += 1;
      }
      return origCharCodeAt.call(this, index);
    } as typeof String.prototype.charCodeAt;
    let encoded: Awaited<ReturnType<typeof executeReadOnlyQueryEncoded>>;
    try {
      encoded = await withFakePg(scanFields, rows, () =>
        executeReadOnlyQueryEncoded('postgres://u:p@localhost/db', input, { preNormalized })
      );
    } finally {
      TextEncoder.prototype.encode = origEncode;
      String.prototype.charCodeAt = origCharCodeAt;
      vi.restoreAllMocks();
    }
    expect(encoded.result.status).toBe('ok');
    if (encoded.result.status !== 'ok') return;
    expect(encoded.result.rowCount).toBe(rowCount);
    // No utf8ByteLength character scan on the encoded path.
    expect(charCodeAtCalls).toBe(0);
    // One encode for columns, one per row, and two numeric metadata chunks; never a full-body
    // re-encode.
    expect(encodeCalls).toBe(rowCount + 3);
    // Largest single encode input is one row (plus escaping), never a joined response body.
    expect(maxEncodeInputLength).toBeLessThan(5_000);
  });

  it('does not allocate per-row UTF-8 buffers in non-encoded mode', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const rows: FakeRowSpec[] = [{ values: [1, 'alpha'] }, { values: [2, 'beta'] }];
    const origEncode = TextEncoder.prototype.encode;
    let encodeCalls = 0;
    TextEncoder.prototype.encode = function countedEncode(this: TextEncoder, value?: string) {
      encodeCalls += 1;
      return origEncode.call(this, value);
    } as typeof TextEncoder.prototype.encode;
    try {
      const plain = await withFakePg(fields, rows, () =>
        executeReadOnlyQuery('postgres://u:p@localhost/db', input, { preNormalized })
      );
      expect(plain.status).toBe('ok');
      if (plain.status !== 'ok') return;
      expect(plain.rows).toEqual([
        [1, 'alpha'],
        [2, 'beta'],
      ]);
      expect(encodeCalls).toBe(0);
    } finally {
      TextEncoder.prototype.encode = origEncode;
      vi.restoreAllMocks();
    }
  });
});

describe('derived DB wire and hard-deadline budgets', () => {
  const baseLimits = {
    maxResponseBytes: 2_000_000,
    maxRows: 1_000,
    maxColumns: 256,
    maxSingleRowWireBytes: 262_144,
    internalColumnCount: INTERNAL_QUERY_COLUMN_COUNT,
  };

  it('preserves the current runtime wire budgets from contract defaults', () => {
    const budgets = computeDbWireBudgets(baseLimits);
    expect(budgets.maxQueryWireBudgetBytes).toBe(4_262_144);
    expect(budgets.maxWireBeforeOversizeAbortBytes).toBe(327_872);
    expect(budgets.maxExplainWireBytesIn).toBe(2_262_144);
    expect(budgets.maxQueryWireBytesIn).toBeGreaterThanOrEqual(5_835_008);
    expect(MAX_QUERY_WIRE_BUDGET_BYTES).toBe(budgets.maxQueryWireBudgetBytes);
    expect(MAX_WIRE_BEFORE_OVERSIZE_ABORT).toBe(budgets.maxWireBeforeOversizeAbortBytes);
    expect(MAX_QUERY_WIRE_BYTES_IN).toBe(budgets.maxQueryWireBytesIn);
    expect(MAX_EXPLAIN_WIRE_BYTES_IN).toBe(budgets.maxExplainWireBytesIn);
  });

  it('scales socket, oversize-abort, and wire budgets when contract limits grow', () => {
    const base = computeDbWireBudgets(baseLimits);
    const moreRowsAndColumns = computeDbWireBudgets({
      ...baseLimits,
      maxRows: 2_000,
      maxColumns: 512,
    });
    expect(moreRowsAndColumns.maxQueryWireBytesIn).toBeGreaterThan(base.maxQueryWireBytesIn);
    // More columns means more `columnsJson` metadata can consume the response cap, so the
    // oversize-abort lower bound conservatively drops instead of assuming stale 256-column metadata.
    expect(moreRowsAndColumns.maxWireBeforeOversizeAbortBytes).toBeLessThan(
      base.maxWireBeforeOversizeAbortBytes
    );
    const largerResponse = computeDbWireBudgets({
      ...baseLimits,
      maxResponseBytes: 4_000_000,
      maxSingleRowWireBytes: 524_288,
    });
    expect(largerResponse.maxQueryWireBudgetBytes).toBe(8_524_288);
    expect(largerResponse.maxQueryWireBytesIn).toBeGreaterThan(base.maxQueryWireBytesIn);
    expect(largerResponse.maxExplainWireBytesIn).toBe(4_524_288);
    expect(largerResponse.maxWireBeforeOversizeAbortBytes).toBeGreaterThan(
      base.maxWireBeforeOversizeAbortBytes
    );
  });

  it('derives the maximum hard DB budget from the timeout components', () => {
    expect(DB_MAX_HARD_BUDGET_MS).toBe(38_000);
    expect(DB_MAX_HARD_BUDGET_MS).toBe(30_000 + DB_CONNECT_TIMEOUT_MS + DB_TEARDOWN_BUDGET_MS);
  });
});
