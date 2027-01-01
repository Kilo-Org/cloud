import { Buffer } from 'node:buffer';
import {
  INTERNAL_READ_PROXY_PATHS,
  InternalReadProxyDbQueryResultSchema,
  internalReadProxyAuditSource,
  isInternalReadProxyAuditEvent,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  computeDbWireBudgets,
  DB_CONNECT_TIMEOUT_MS,
  DB_MAX_HARD_BUDGET_MS,
  DB_TEARDOWN_BUDGET_MS,
  executeReadOnlyExplain,
  executeReadOnlyQuery,
  executeReadOnlyQueryEncoded,
  INTERNAL_QUERY_COLUMN_COUNT,
  INTERNAL_QUERY_COLUMN_OFFSETS,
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
    const auditEvent = record.mock.calls[0]?.[0];
    expect(auditEvent).toMatchObject({
      type: 'ai.kilo.internal_read_proxy.query.failed',
      data: { attributes: { resultStatus: 'timeout', errorCode: '57014' } },
    });
    expect(isInternalReadProxyAuditEvent(auditEvent)).toBe(true);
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
            errorCode: 'TypeError',
            bytesOut: new TextEncoder().encode(
              JSON.stringify({ status: 'unavailable', retryAfterSeconds: 30 })
            ).byteLength,
          },
        },
      });
      expect(isInternalReadProxyAuditEvent(auditEvent)).toBe(true);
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

describe('query.failed audit error codes', () => {
  const DB_REQUEST_ATTRIBUTES = {
    sqlSha256: 'a'.repeat(64),
    sqlLength: 8,
    sqlPreview: 'SELECT 1',
  };

  it.each([
    {
      name: 'upstream query_error result',
      service: 'sentry' as const,
      operation: 'release.get',
      requestAttributes: REQUEST_ATTRIBUTES,
      result: { status: 'query_error' as const, code: 'upstream_400', message: 'bad request' },
      expectedErrorCode: 'upstream_400',
    },
    {
      name: 'database query_error result',
      service: 'db' as const,
      operation: 'query',
      requestAttributes: DB_REQUEST_ATTRIBUTES,
      result: { status: 'query_error' as const, code: '57014', message: 'Query exceeded timeout' },
      expectedErrorCode: '57014',
    },
  ])(
    'captures bounded errorCode for $name without changing the HTTP wire body',
    async ({ service, operation, requestAttributes, result, expectedErrorCode }) => {
      const record = vi.fn(async (_event: AuditEvent) => undefined);
      const response = await runAdmittedQuery({
        config,
        service,
        operation,
        actor: { kind: 'user', id: 'admin-audit-test' },
        auditTokenId: TOKEN_ID,
        lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
        dispatch: {
          kind: 'ready',
          executor: async () => encodeRouteOutput(result),
          requestAttributes,
        },
        recordAudit: record,
        releaseLease: async () => ({ outcomeRecorded: false }),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toBe(JSON.stringify(result));
      const auditEvent = record.mock.calls[0]?.[0];
      expect(auditEvent).toMatchObject({
        type: 'ai.kilo.internal_read_proxy.query.failed',
        data: {
          attributes: {
            resultStatus: 'query_error',
            errorCode: expectedErrorCode,
          },
        },
      });
      expect(auditEvent).toBeDefined();
      if (auditEvent === undefined) return;
      expect(isInternalReadProxyAuditEvent(auditEvent)).toBe(true);
    }
  );

  it('propagates ExecuteQueryOptions.onErrorCode through the DB route for failed results', async () => {
    const route = findRoute(INTERNAL_READ_PROXY_PATHS.dbQuery);
    if (route === undefined) throw new Error('expected DB query route');
    const parsed = route.parse({ sql: 'SELECT 1' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const executor = await parsed.request.connect(
      { DB_REPLICA: { connectionString: 'postgres://localhost/db' } } as never,
      {
        executeQuery: async (_connectionString, _body, options) => {
          expect(typeof options?.onErrorCode).toBe('function');
          options?.onErrorCode?.('57014');
          return { status: 'timeout' };
        },
      },
      () => undefined,
      { kind: 'workload', workload: 'test' } as never
    );
    expect(typeof executor).toBe('function');
    if (typeof executor !== 'function') return;
    const output = await executor({ hardDeadlineMs: Date.now() + 10_000 });
    expect(output.status).toBe('timeout');
    expect(output.errorCode).toBe('57014');
    expect(new TextDecoder().decode(output.encodedBody)).toBe(
      JSON.stringify({ status: 'timeout' })
    );
  });

  it.each([
    ['malformed code', 'bad-code'],
    ['unbounded code', 'A'.repeat(65)],
    ['credential-shaped code', ['phx_', 'A'.repeat(20)].join('')],
  ])('omits %s from query.failed audits and route metadata', async (_, invalidCode) => {
    const result = {
      status: 'query_error' as const,
      code: invalidCode,
      message: 'failure',
    };
    const encoded = encodeRouteOutput(result);
    expect(encoded.errorCode).toBeUndefined();
    // The wire body still carries the original result unchanged.
    expect(new TextDecoder().decode(encoded.encodedBody)).toBe(JSON.stringify(result));

    const record = vi.fn(async (_event: AuditEvent) => undefined);
    const response = await runAdmittedQuery({
      config,
      service: 'db',
      operation: 'query',
      actor: { kind: 'user', id: 'admin-audit-test' },
      auditTokenId: TOKEN_ID,
      lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
      dispatch: {
        kind: 'ready',
        executor: async () => ({ ...encoded, errorCode: invalidCode }),
        requestAttributes: DB_REQUEST_ATTRIBUTES,
      },
      recordAudit: record,
      releaseLease: async () => ({ outcomeRecorded: false }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe(JSON.stringify(result));
    const auditEvent = record.mock.calls[0]?.[0];
    expect(auditEvent).toMatchObject({
      type: 'ai.kilo.internal_read_proxy.query.failed',
      data: { attributes: { resultStatus: 'query_error' } },
    });
    expect(auditEvent?.data.attributes).not.toHaveProperty('errorCode');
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
  const wrapperFields = Array.from({ length: INTERNAL_QUERY_COLUMN_COUNT }, (_, idx) => ({
    name: `_irp_col_${idx}`,
    dataTypeID: idx === INTERNAL_QUERY_COLUMN_OFFSETS.more ? 16 : 23,
  }));
  const allFields = [...userFields, ...wrapperFields];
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
          const wrapperValues = new Array<unknown>(INTERNAL_QUERY_COLUMN_COUNT).fill(0);
          wrapperValues[INTERNAL_QUERY_COLUMN_OFFSETS.rn] = idx + 1;
          wrapperValues[INTERNAL_QUERY_COLUMN_OFFSETS.more] = spec.hasMore ?? false;
          query.emit('row', [...spec.values, ...wrapperValues], {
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
      const queryCodes: string[] = [];
      const explainCodes: string[] = [];
      const options = { hardDeadlineMs: now - 1 };
      const query = await executeReadOnlyQuery(
        connectionString,
        { sql: 'SELECT 1' },
        { ...options, onErrorCode: code => queryCodes.push(code) }
      );
      const explain = await executeReadOnlyExplain(
        connectionString,
        { sql: 'SELECT 1' },
        { ...options, onErrorCode: code => explainCodes.push(code) }
      );
      expect(query).toEqual({ status: 'timeout' });
      expect(explain).toEqual({ status: 'timeout' });
      expect(queryCodes).toEqual(['57014']);
      expect(explainCodes).toEqual(['57014']);
      expect(guard.constructions()).toBe(0);
    } finally {
      guard.restore();
      vi.restoreAllMocks();
    }
  });

  it.each([
    {
      name: 'after connecting',
      explain: false,
      dateSequence: [0, 5_000],
    },
    {
      name: 'after the preamble',
      explain: false,
      dateSequence: [0, 0, 0, 5_000],
    },
    {
      name: 'before issuing a query',
      explain: false,
      dateSequence: [0, 0, 0, 0, 5_000],
    },
    {
      name: 'after an explain query',
      explain: true,
      dateSequence: [0, 0, 0, 0, 0, 5_000],
    },
  ])('reports 57014 when the budget expires $name', async ({ explain, dateSequence }) => {
    const now = 1_700_000_000_000;
    const origClient = pg.Client;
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
      query() {
        return Promise.resolve({ rows: [], fields: [] });
      }
    }
    pg.Client = FakeClient as unknown as typeof pg.Client;
    const dateSpy = vi.spyOn(Date, 'now');
    let call = 0;
    dateSpy.mockImplementation(() => {
      const offset = dateSequence[call] ?? dateSequence[dateSequence.length - 1] ?? 0;
      call += 1;
      return now + offset;
    });
    const codes: string[] = [];
    try {
      const options = {
        hardDeadlineMs: now + 5_000,
        onErrorCode: (code: string) => codes.push(code),
      };
      const result = explain
        ? await executeReadOnlyExplain(connectionString, { sql: 'SELECT 1' }, options)
        : await executeReadOnlyQuery(connectionString, { sql: 'SELECT 1' }, options);
      expect(result).toEqual({ status: 'timeout' });
      expect(codes).toEqual(['57014']);
    } finally {
      pg.Client = origClient;
      dateSpy.mockRestore();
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
        expect('rows' in encoded.result).toBe(false);
        expect(encoded.result.rowCount).toBe(plain.rowCount);
        expect(encoded.result.truncated).toBe(plain.truncated);
        expect(encoded.result.columns).toEqual(plain.columns);
        expect(encoded.result.durationMs).toBe(plain.durationMs);
        const expected = JSON.stringify({ ...plain, durationMs: encoded.result.durationMs });
        const decoded = new TextDecoder().decode(encoded.preEncodedBody);
        expect(decoded).toBe(expected);
        expect(encoded.preEncodedBody).toEqual(new TextEncoder().encode(expected));
        expect(InternalReadProxyDbQueryResultSchema.safeParse(JSON.parse(decoded)).success).toBe(
          true
        );
        if (plain.rowCount > 0) {
          expect(
            InternalReadProxyDbQueryResultSchema.safeParse({ ...encoded.result, rows: [] }).success
          ).toBe(false);
        }
      } finally {
        vi.restoreAllMocks();
      }
    });
  }

  it('derives wrapper column count and row offsets from one canonical mapping', async () => {
    expect(INTERNAL_QUERY_COLUMN_OFFSETS).toEqual({ rn: 0, len: 1, cum: 2, more: 3 });
    expect(INTERNAL_QUERY_COLUMN_COUNT).toBe(Object.keys(INTERNAL_QUERY_COLUMN_OFFSETS).length);
    const rows: FakeRowSpec[] = [
      { values: [1, 'first'] },
      { values: [2, 'lookahead'], hasMore: true },
    ];
    const result = await withFakePg(fields, rows, () =>
      executeReadOnlyQuery('postgres://localhost/db', input, { preNormalized })
    );
    expect(result).toMatchObject({
      status: 'ok',
      columns: [
        { name: 'id', dataTypeId: 23 },
        { name: 'txt', dataTypeId: 25 },
      ],
      rows: [
        [1, 'first'],
        [2, 'lookahead'],
      ],
      rowCount: 2,
      truncated: true,
    });
  });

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

type DeferredRecord = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
};

function createDeferred(): DeferredRecord {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  return { promise, resolve, reject };
}

const flushMacrotask = (): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, 0);
  });

async function withControlledPg<T>(
  behavior: {
    rollback: DeferredRecord;
    end: DeferredRecord;
  },
  run: (state: { rollbacks: number; ends: number }) => Promise<T>
): Promise<T> {
  const origClient = pg.Client;
  const allFields = [
    { name: 'n', dataTypeID: 23 },
    { name: '_irp_rn', dataTypeID: 23 },
    { name: '_irp_ln', dataTypeID: 23 },
    { name: '_irp_cm', dataTypeID: 20 },
    { name: '_irp_mr', dataTypeID: 16 },
  ];
  const state = { rollbacks: 0, ends: 0 };
  class FakeClient {
    on() {
      return this;
    }
    async connect() {
      return undefined;
    }
    end() {
      state.ends += 1;
      return behavior.end.promise;
    }
    query(...args: unknown[]) {
      const query = args[0];
      if (query === 'ROLLBACK') {
        state.rollbacks += 1;
        return behavior.rollback.promise;
      }
      if (query instanceof pg.Query) {
        query.emit('row', [1, 1, 0, 0, false], { fields: allFields });
        query.emit('end', { fields: allFields });
      }
      return Promise.resolve({ rows: [], fields: [] });
    }
  }
  pg.Client = FakeClient as unknown as typeof pg.Client;
  try {
    return await run(state);
  } finally {
    pg.Client = origClient;
  }
}

describe('post-query teardown scheduling', () => {
  const connectionString = 'postgres://localhost/db';

  it('returns the result before deferred ROLLBACK and client.end settle when waitUntil is provided', async () => {
    const rollback = createDeferred();
    const end = createDeferred();
    try {
      await withControlledPg({ rollback, end }, async state => {
        const scheduled: Promise<unknown>[] = [];
        let settled = false;
        let settledResult: unknown;
        const execution = executeReadOnlyQuery(
          connectionString,
          { sql: 'SELECT 1' },
          { waitUntil: promise => scheduled.push(promise) }
        );
        void execution.then(result => {
          settled = true;
          settledResult = result;
        });
        for (let i = 0; i < 10 && !settled; i += 1) {
          await flushMacrotask();
        }
        expect(settled).toBe(true);
        expect(settledResult).toMatchObject({ status: 'ok', rowCount: 1 });
        expect(scheduled).toHaveLength(1);
        expect(state.rollbacks).toBe(1);
        expect(state.ends).toBe(0);

        let cleanupSettled = false;
        void scheduled[0].then(() => {
          cleanupSettled = true;
        });
        await flushMacrotask();
        expect(cleanupSettled).toBe(false);

        rollback.resolve();
        for (let i = 0; i < 10 && state.ends === 0; i += 1) {
          await flushMacrotask();
        }
        expect(state.ends).toBe(1);
        end.resolve();
        await scheduled[0];
        expect(cleanupSettled).toBe(true);
      });
    } finally {
      rollback.resolve();
      end.resolve();
    }
  });

  it('swallows teardown rejections so the waitUntil promise never rejects', async () => {
    const rollback = createDeferred();
    const end = createDeferred();
    try {
      await withControlledPg({ rollback, end }, async state => {
        const scheduled: Promise<unknown>[] = [];
        const result = await executeReadOnlyQuery(
          connectionString,
          { sql: 'SELECT 1' },
          { waitUntil: promise => scheduled.push(promise) }
        );
        expect(result).toMatchObject({ status: 'ok', rowCount: 1 });
        expect(scheduled).toHaveLength(1);
        rollback.reject(new Error('rollback failed'));
        for (let i = 0; i < 10 && state.ends === 0; i += 1) {
          await flushMacrotask();
        }
        expect(state.ends).toBe(1);
        end.reject(new Error('end failed'));
        await expect(scheduled[0]).resolves.toBeUndefined();
      });
    } finally {
      rollback.resolve();
      end.resolve();
    }
  });

  it('awaits bounded teardown before resolving when waitUntil is omitted', async () => {
    const rollback = createDeferred();
    const end = createDeferred();
    try {
      await withControlledPg({ rollback, end }, async state => {
        let settled = false;
        const execution = executeReadOnlyQuery(connectionString, { sql: 'SELECT 1' });
        void execution.then(() => {
          settled = true;
        });
        for (let i = 0; i < 10; i += 1) {
          await flushMacrotask();
        }
        expect(state.rollbacks).toBe(1);
        expect(settled).toBe(false);

        rollback.resolve();
        for (let i = 0; i < 10 && state.ends === 0; i += 1) {
          await flushMacrotask();
        }
        expect(state.ends).toBe(1);
        await flushMacrotask();
        expect(settled).toBe(false);

        end.resolve();
        await expect(execution).resolves.toMatchObject({ status: 'ok', rowCount: 1 });
        expect(settled).toBe(true);
      });
    } finally {
      rollback.resolve();
      end.resolve();
    }
  });

  describe('per-query deadline timer cleanup', () => {
    const connectionString = 'postgres://localhost/db';
    const timeoutMs = 5_000;

    async function withDispatchPg<T>(
      queryImpl: (query: unknown) => unknown,
      run: (state: { destroyed: boolean }) => Promise<T>
    ): Promise<T> {
      const origClient = pg.Client;
      const state = { destroyed: false };
      class FakeClient {
        connection = {
          stream: {
            destroy: () => {
              state.destroyed = true;
            },
          },
        };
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
            return queryImpl(query);
          }
          return Promise.resolve({ rows: [], fields: [] });
        }
      }
      pg.Client = FakeClient as unknown as typeof pg.Client;
      try {
        return await run(state);
      } finally {
        pg.Client = origClient;
      }
    }

    it('clears the deadline timer when client.query throws synchronously', async () => {
      vi.useFakeTimers();
      try {
        await withDispatchPg(
          () => {
            throw new Error('sync dispatch failed');
          },
          async state => {
            const result = await executeReadOnlyQuery(connectionString, {
              sql: 'SELECT 1',
              timeoutMs,
            });
            expect(result.status).toBe('unavailable');
            expect(vi.getTimerCount()).toBe(0);
            await vi.advanceTimersByTimeAsync(timeoutMs + 60_000);
            expect(state.destroyed).toBe(false);
          }
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('never arms the deadline timer when query setup throws synchronously', async () => {
      vi.useFakeTimers();
      try {
        await withDispatchPg(
          () => Promise.resolve({ rows: [], fields: [] }),
          async state => {
            const result = await executeReadOnlyQuery(connectionString, {
              sql: 'SELECT 1',
              timeoutMs,
              params: {
                [Symbol.iterator]() {
                  throw new Error('sync setup failed');
                },
              } as unknown as (string | number | boolean | null)[],
            });
            expect(result.status).toBe('unavailable');
            expect(vi.getTimerCount()).toBe(0);
            await vi.advanceTimersByTimeAsync(timeoutMs + 60_000);
            expect(state.destroyed).toBe(false);
          }
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('forwards request waitUntil into DB route execution options', async () => {
    const route = findRoute(INTERNAL_READ_PROXY_PATHS.dbQuery);
    if (route === undefined) throw new Error('expected DB query route');
    const parsed = route.parse({ sql: 'SELECT 1' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const waitUntil = vi.fn();
    let capturedOptions: { waitUntil?: (promise: Promise<unknown>) => void } | undefined;
    const executor = await parsed.request.connect(
      { DB_REPLICA: { connectionString } } as never,
      {
        executeQuery: async (_connectionString, _body, options) => {
          capturedOptions = options;
          return {
            status: 'ok',
            columns: [],
            rows: [],
            rowCount: 0,
            truncated: false,
            durationMs: 1,
          };
        },
      },
      waitUntil,
      { kind: 'workload', workload: 'test' } as never
    );
    expect(typeof executor).toBe('function');
    if (typeof executor !== 'function') return;
    await executor({ hardDeadlineMs: Date.now() + 10_000 });
    expect(capturedOptions?.waitUntil).toBe(waitUntil);
  });

  it('returns DB teardown with the route output so lease release can wait for it', async () => {
    const route = findRoute(INTERNAL_READ_PROXY_PATHS.dbQuery);
    if (route === undefined) throw new Error('expected DB query route');
    const parsed = route.parse({ sql: 'SELECT 1' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const teardown = createDeferred();
    const scheduled: Promise<unknown>[] = [];
    const executor = await parsed.request.connect(
      { DB_REPLICA: { connectionString } } as never,
      {
        executeQuery: async (_connectionString, _body, options) => {
          options?.onTeardown?.(teardown.promise);
          options?.waitUntil?.(teardown.promise);
          return {
            status: 'ok',
            columns: [],
            rows: [],
            rowCount: 0,
            truncated: false,
            durationMs: 1,
          };
        },
      },
      promise => scheduled.push(promise),
      { kind: 'workload', workload: 'test' } as never
    );
    expect(typeof executor).toBe('function');
    if (typeof executor !== 'function') return;
    const output = await executor({ hardDeadlineMs: Date.now() + 10_000 });
    expect(output.teardown).toBe(teardown.promise);
    expect(scheduled).toEqual([teardown.promise]);
    teardown.resolve();
    await teardown.promise;
  });

  it('keeps the concurrency lease held until teardown settles, then releases it via waitUntil', async () => {
    const teardown = createDeferred();
    const scheduled: Promise<unknown>[] = [];
    const releaseCalls: Array<{ event: AuditEvent | null; retainLease?: boolean }> = [];
    const responsePromise = runAdmittedQuery({
      config,
      service: 'db',
      operation: 'query',
      actor: { kind: 'user', id: 'admin-audit-test' },
      auditTokenId: TOKEN_ID,
      lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
      dispatch: {
        kind: 'ready',
        executor: async () => ({
          ...encodeRouteOutput(payload),
          teardown: teardown.promise,
        }),
        requestAttributes: REQUEST_ATTRIBUTES,
      },
      recordAudit: async () => undefined,
      releaseLease: async (event, options) => {
        releaseCalls.push({ event, retainLease: options?.retainLease });
        return { outcomeRecorded: options?.retainLease === true, live: true };
      },
      waitUntil: promise => scheduled.push(promise),
    });

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(payload);
    expect(releaseCalls).toHaveLength(1);
    expect(releaseCalls[0]?.event).not.toBeNull();
    expect(releaseCalls[0]?.retainLease).toBe(true);
    expect(scheduled).toHaveLength(1);

    await flushMacrotask();
    expect(releaseCalls).toHaveLength(1);

    teardown.resolve();
    await scheduled[0];
    expect(releaseCalls).toHaveLength(2);
    expect(releaseCalls[1]).toEqual({ event: null, retainLease: undefined });
  });

  it('does not schedule deferred lease release when the outcome could not be audited', async () => {
    const teardown = createDeferred();
    const scheduled: Promise<unknown>[] = [];
    const releaseLease = vi.fn(
      async (_event: AuditEvent | null, _options?: { retainLease?: boolean }) => ({
        outcomeRecorded: false,
      })
    );
    const response = await runAdmittedQuery({
      config,
      service: 'db',
      operation: 'query',
      actor: { kind: 'user', id: 'admin-audit-test' },
      auditTokenId: TOKEN_ID,
      lease: { expiresAtMs: Date.now() + 45_000, admittedRecorded: true },
      dispatch: {
        kind: 'ready',
        executor: async () => ({
          ...encodeRouteOutput(payload),
          teardown: teardown.promise,
        }),
        requestAttributes: REQUEST_ATTRIBUTES,
      },
      recordAudit: async () => {
        throw new Error('audit unavailable');
      },
      releaseLease,
      waitUntil: promise => scheduled.push(promise),
    });

    expect(response.status).toBe(503);
    teardown.resolve();
    await flushMacrotask();
    expect(scheduled).toHaveLength(0);
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(releaseLease.mock.calls[0]?.[0]).not.toBeNull();
  });
});
