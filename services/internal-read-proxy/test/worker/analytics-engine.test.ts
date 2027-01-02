import {
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  INTERNAL_READ_PROXY_PATHS,
  InternalReadProxyAeSqlResultSchema,
  InternalReadProxyManageResultSchema,
  UTS_STAFF_AUTHORIZATION_HEADER,
  isInternalReadProxyAuditEvent,
  type BundleResult,
} from '@kilocode/sts-contracts';
import type * as StsContractsModule from '@kilocode/sts-contracts';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CF_ACCOUNT_ID, readConfig, type Env } from '../../src/env';
import {
  AE_CATALOG_CACHE_TTL_MS,
  AE_RESULT_CACHE_TTL_MS,
  AnalyticsEngineResultCache,
  BoundedUtf8Writer,
  invalidateAnalyticsEngineCache,
} from '../../src/analytics-engine/query';
import {
  DEFAULT_AE_TIMESTAMP_PREDICATE,
  aeTimestampPredicate,
  applyAeLimit,
  derivedColumns,
  guardAeSql,
  type Token,
} from '../../src/analytics-engine/sql-guard';
import { handleRequest } from '../../src/index';
import { sha256Hex } from '../../src/token-ledger';
import { queryAuditEvents } from './audit-events';
import { fakeAuthDeps, withMintBindingFor } from './fake-auth';

const mockContractState = vi.hoisted(() => ({ maxResultRows: 1_000 }));

vi.mock('@kilocode/sts-contracts', async () => {
  const actual = await vi.importActual<typeof StsContractsModule>('@kilocode/sts-contracts');
  return {
    ...actual,
    get INTERNAL_READ_PROXY_MAX_RESULT_ROWS() {
      return mockContractState.maxResultRows;
    },
  };
});

const SECRET = 'IRP_CF_AE_READ_TOKEN';
const UPSTREAM_TOKEN = 'fixture-ae-token';
const AE_SQL_URL = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/analytics_engine/sql`;
const VALID_SQL = 'SELECT blob1 FROM o11y_api_metrics';
const TIMESTAMP_PREDICATE = DEFAULT_AE_TIMESTAMP_PREDICATE;
const MAX_BYTES = 2 * 1024 * 1024;
const config = readConfig(env);

beforeEach(() => {
  invalidateAnalyticsEngineCache();
});

function sts(token: string | null): NonNullable<Env['STS']> {
  return {
    async getBundle(): Promise<BundleResult> {
      return {
        status: 'ok',
        workload: 'internal-read-proxy',
        environment: 'development',
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: new Date().toISOString(),
        secrets: token === null ? {} : { [SECRET]: { value: token, version: 1 } },
        missing: token === null ? [SECRET] : [],
      };
    },
    async mintTokens() {
      throw new Error('Tests inject authority; they do not mint STS tokens');
    },
  };
}

let subjectSeq = 0;
function nextSubject(): string {
  subjectSeq += 1;
  return `admin-ae-${subjectSeq}`;
}

async function post(
  path: string,
  body: unknown,
  fetchImpl: typeof fetch,
  token?: string,
  secret = sts(UPSTREAM_TOKEN),
  subject = 'admin-ae'
) {
  const ctx = createExecutionContext();
  const response = await handleRequest(
    new Request(`https://internal-read-proxy.test${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token ?? 'fake-sts'}`,
        [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
    { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', ...env, STS: secret },

    ctx,
    { authDeps: () => withMintBindingFor(fakeAuthDeps({}, subject), path, body), fetch: fetchImpl }
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function mintToken(fetchImpl: typeof fetch, subject = nextSubject()) {
  const response = await post(
    INTERNAL_READ_PROXY_PATHS.tokensMint,
    { service: 'analytics-engine', name: 'Analytics Engine test', permissionGeneration: 1 },
    fetchImpl,
    undefined,
    undefined,
    subject
  );
  const result = InternalReadProxyManageResultSchema.parse(await response.json());
  if (result.status !== 'minted') throw new Error(`expected a token; got ${result.status}`);
  return { ...result, subject };
}

async function query(body: unknown, fetchImpl: typeof fetch, secret?: NonNullable<Env['STS']>) {
  const { token, summary, subject } = await mintToken(fetchImpl);
  const response = await post(
    INTERNAL_READ_PROXY_PATHS.analyticsEngineSql,
    body,
    fetchImpl,
    token,
    secret,
    subject
  );
  const text = await response.text();
  return {
    status: response.status,
    body: InternalReadProxyAeSqlResultSchema.parse(JSON.parse(text)),
    bytes: new TextEncoder().encode(text).byteLength,
    tokenId: summary.tokenId,
  };
}

describe('Analytics Engine data plane', () => {
  it('sends one bounded read, transposes columns, redacts cells, truncates, and audits metadata', async () => {
    const sql =
      "select blob1 AS score, blob2 AS note FROM `o11y_api_metrics` WHERE blob3 = 'private-é-value';";
    const credential = ['xaat', 'fixture_token_value'].join('-');
    const ip = '192.0.2.17';
    const upstreamSql = sql
      .slice(0, -1)
      .replace('WHERE blob3 =', `WHERE ${TIMESTAMP_PREDICATE} AND (blob3 =`);
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [
          { name: 'score', type: 'Int64' },
          { name: 'note', type: 'String' },
        ],
        data: [
          { note: `${credential} from ${ip}`, score: 9 },
          { score: 10, note: 'omitted' },
        ],
        rows: 2,
      })
    );
    const result = await query({ sql, maxRows: 1, timeoutMs: 1_000 }, fetchImpl);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      status: 'ok',
      columns: [
        { name: 'score', type: 'Int64' },
        { name: 'note', type: 'String' },
      ],
      rows: [[9, '[secret] from [ip]']],
      rowCount: 1,
      truncated: true,
      durationMs: expect.any(Number),
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(AE_SQL_URL);
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${UPSTREAM_TOKEN}`,
        'content-type': 'text/plain; charset=utf-8',
        'user-agent': 'kilo-internal-read-proxy/1.0',
      },
      body: `${upstreamSql}) LIMIT 2 FORMAT JSON`,
      signal: expect.any(AbortSignal),
    });

    const events = await queryAuditEvents(env, config, 'analytics-engine', result.tokenId);
    const admitted = events.find(
      event => event.type === 'ai.kilo.internal_read_proxy.query.admitted'
    );
    const executed = events.find(
      event => event.type === 'ai.kilo.internal_read_proxy.query.executed'
    );
    const attributes = {
      service: 'analytics-engine',
      operation: 'sql',
      target: 'o11y_api_metrics',
      tokenId: result.tokenId,
      requestSha256: await sha256Hex(sql),
      requestLength: new TextEncoder().encode(sql).byteLength,
      requestPreview: 'select blob1 AS score, blob2 AS note FROM ? WHERE blob3 = ?;',
    };
    expect(admitted?.data.attributes).toEqual(attributes);
    expect(executed?.data.attributes).toEqual({
      ...attributes,
      resultStatus: 'ok',
      durationMs: expect.any(Number),
      rowCount: 1,
      truncated: true,
      bytesOut: result.bytes,
    });
    for (const event of events) expect(isInternalReadProxyAuditEvent(event)).toBe(true);
    for (const privateValue of ['private-é-value', credential, ip, UPSTREAM_TOKEN]) {
      expect(JSON.stringify(events)).not.toContain(privateValue);
    }
  });

  it.each(['0xdeadbeef', '0B101_010', '0o123', '1_000_000', '12_34.56_78', '1_000e5'])(
    'elides %s from the SQL audit preview while appending the server-side LIMIT',
    async literal => {
      const sql = `SELECT ${literal} FROM o11y_api_metrics`;
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ meta: [], data: [] }));
      const result = await query({ sql }, fetchImpl);
      expect(result.status).toBe(200);
      expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe(
        `${sql} WHERE ${TIMESTAMP_PREDICATE} LIMIT 1001 FORMAT JSON`
      );
      const events = await queryAuditEvents(env, config, 'analytics-engine', result.tokenId);
      expect(events.map(event => event.data.attributes.requestPreview)).toEqual([
        'SELECT ? FROM o11y_api_metrics',
        'SELECT ? FROM o11y_api_metrics',
      ]);
    }
  );

  it('scrubs addresses and values under sensitive keys in Analytics Engine output', async () => {
    const email = 'reader@example.test';
    const ip = '192.0.2.17';
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [
          { name: 'blob1', type: 'String' },
          { name: 'api_key', type: 'String' },
          { name: email, type: 'String' },
        ],
        data: [
          {
            blob1: [
              {
                note: `from ${email} at src_${ip}_end`,
                authorization: 'opaque-value',
                nested: { password: { value: 'opaque-value' }, token_count: '42' },
                [email]: `src_${ip}_end`,
              },
            ],
            api_key: 'another-opaque-value',
            [email]: 'ordinary value',
          },
        ],
      })
    );
    const result = await query({ sql: VALID_SQL }, fetchImpl);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'ok',
      columns: [{ name: 'blob1' }, { name: 'api_key' }, { name: '[email]' }],
      rows: [
        [
          [
            {
              note: 'from [email] at src_[ip]_end',
              authorization: '[secret]',
              nested: { password: '[secret]', token_count: '42' },
              '[email]': 'src_[ip]_end',
            },
          ],
          '[secret]',
          'ordinary value',
        ],
      ],
    });
  });

  it('scrubs punycode and overlapping emails and preserves colliding email keys in Analytics Engine output', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [{ name: 'blob1', type: 'String' }],
        data: [
          {
            blob1: {
              'a@example.com': 1,
              'b@example.com': 2,
              note: 'person@example.xn--p1ai user@host@example.com a@b@c@example.com',
            },
          },
        ],
      })
    );
    const result = await query({ sql: VALID_SQL }, fetchImpl);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'ok',
      rows: [
        [
          {
            '[email]': 1,
            '[email]#2': 2,
            note: '[email] user@[email] a@b@[email]',
          },
        ],
      ],
    });
  });

  it('preserves session token metrics while masking credential fields', async () => {
    const sql = `
      SELECT double6 AS total_tokens, double6 AS access_token_count,
             true AS cookie_enabled, blob1 AS access_token, blob2 AS api_key,
             blob3 AS authorization
      FROM o11y_session_metrics
    `;
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [
          { name: 'total_tokens', type: 'UInt64' },
          { name: 'access_token_count', type: 'UInt64' },
          { name: 'cookie_enabled', type: 'Bool' },
          { name: 'access_token', type: 'String' },
          { name: 'api_key', type: 'String' },
          { name: 'authorization', type: 'String' },
        ],
        data: [
          {
            total_tokens: 1234,
            access_token_count: 7,
            cookie_enabled: true,
            access_token: 'opaque-access-value',
            api_key: 'opaque-key-value',
            authorization: 'opaque-auth-value',
          },
        ],
      })
    );
    const result = await query({ sql }, fetchImpl);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'ok',
      rows: [[1234, 7, '[secret]', '[secret]', '[secret]', '[secret]']],
    });
  });

  it.each([
    ['SELECT c FROM (SELECT blob1 AS password, blob1 AS x FROM o11y_api_metrics) AS s', 'c', false],
    ['SELECT password AS c FROM o11y_api_metrics', 'c', true],
    ['SELECT password c FROM o11y_api_metrics', 'c', true],
    ['SELECT password AS "a""b" FROM o11y_api_metrics', 'a"b', true],
    ['SELECT password AS `a``b` FROM o11y_api_metrics', 'a`b', true],
    ['SELECT "a""b" AS c FROM (SELECT password AS "a""b" FROM o11y_api_metrics) AS s', 'c', true],
    ['SELECT lower(`api_key`) AS c FROM o11y_api_metrics', 'c', true],
    ['SELECT b AS c FROM (SELECT password AS b FROM o11y_api_metrics) AS s', 'c', true],
    ['SELECT lower(b) FROM (SELECT password AS b FROM o11y_api_metrics) AS s', 'lower(b)', true],
    ['SELECT count(session_id) AS c FROM o11y_api_metrics', 'c', false],
    ['SELECT sum(tokens) AS c FROM o11y_api_metrics', 'c', false],
    ["SELECT properties['blob1'] AS c FROM o11y_api_metrics", 'c', false],
    ['SELECT arr[1] AS c FROM o11y_api_metrics', 'c', false],
    ['SELECT arr[-1] AS c FROM o11y_api_metrics', 'c', false],
    ['SELECT `arr`[1] AS c FROM o11y_api_metrics', 'c', false],
    ["SELECT properties['password'] AS c FROM o11y_api_metrics", 'c', true],
    ["SELECT ['password'] AS c FROM o11y_api_metrics", 'c', false],
    ['SELECT `arr`[`k`] AS c FROM o11y_api_metrics', 'c', true],
    ["SELECT properties[toString('password')] AS c FROM o11y_api_metrics", 'c', true],
    [
      "SELECT CASE WHEN blob1 = 'x' THEN properties ELSE properties END['password'] AS c FROM o11y_api_metrics",
      'c',
      true,
    ],
    ["SELECT first['password'] AS c FROM o11y_api_metrics", 'c', true],
    ["SELECT left['password'] AS c FROM o11y_api_metrics", 'c', true],
    ["SELECT window['password'] AS c FROM o11y_api_metrics", 'c', true],
    ["SELECT ALL by['password'] AS c FROM o11y_api_metrics", 'c', true],
    ["SELECT DISTINCT by['password'] AS c FROM o11y_api_metrics", 'c', true],
    ["SELECT DISTINCT ON (blob1) by['password'] AS c FROM o11y_api_metrics", 'c', true],
    ["SELECT where['password'] AS c FROM o11y_api_metrics", 'c', true],
    ["SELECT NOT by['password'] AS c FROM o11y_api_metrics", 'c', true],
    ["SELECT DISTINCT ['password'] AS c FROM o11y_api_metrics", 'c', false],
    ["SELECT ALL ['password'] AS c FROM o11y_api_metrics", 'c', false],
    ["SELECT c FROM (SELECT where['password'] AS c FROM o11y_api_metrics)", 'c', true],
    ["SELECT (SELECT by['password']) AS c FROM o11y_api_metrics", 'c', true],
  ])('redacts %s by the column its output derives from', async (sql, name, redacted) => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ meta: [{ name, type: 'UInt64' }], data: [{ [name]: 42 }, { [name]: null }] })
    );
    const { body } = await query({ sql }, fetchImpl);
    expect(body).toMatchObject({ status: 'ok', rows: [[redacted ? '[secret]' : 42], [null]] });
  });

  it('masks top-level columns the shared field-key test names, not only the anchored key regex', async () => {
    const sql = `
      SELECT double1 AS token_count, blob1 AS access_key, blob2 AS password_hash,
             blob3 AS token_value
      FROM o11y_session_metrics
    `;
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [
          { name: 'token_count', type: 'UInt64' },
          { name: 'access_key', type: 'String' },
          { name: 'password_hash', type: 'String' },
          { name: 'token_value', type: 'String' },
        ],
        data: [
          {
            token_count: 42,
            access_key: 'opaque-access-key',
            password_hash: 'opaque-hash',
            token_value: 'opaque-token',
          },
        ],
      })
    );
    const result = await query({ sql }, fetchImpl);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'ok',
      rows: [[42, '[secret]', '[secret]', '[secret]']],
    });
  });

  it('masks common credential names without masking longer telemetry aliases', async () => {
    const credentialKeys = [
      'session_id',
      'session_key',
      'auth_header',
      'bearer',
      'passphrase',
      'encryption_key',
      'master_key',
      'service_key',
      'secret_key',
      'jwt',
      'pat',
      'oauth_secret',
      'signing_key',
      'hmac_key',
      'dsn',
      'connection_string',
      'database_url',
      'accessToken',
      'refreshToken',
      'idToken',
      'authToken',
      'apiKey',
      'privateKey',
      'clientSecret',
      'webhookSecret',
      'secretKey',
      'sessionId',
      'setCookie',
      'databaseUrl',
      'connectionString',
    ];
    const metrics = {
      authorization_mode: 'enabled',
      prompt_tokens: '1234',
      path: '/api/health',
      pattern: 'metric-*',
    };
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [{ name: 'blob1', type: 'Object' }],
        data: [
          {
            blob1: {
              ...metrics,
              ...Object.fromEntries(credentialKeys.map(key => [key, 'opaque'])),
            },
          },
        ],
      })
    );
    const result = await query({ sql: VALID_SQL }, fetchImpl);
    expect(result.body).toMatchObject({
      status: 'ok',
      rows: [[{ ...metrics, ...Object.fromEntries(credentialKeys.map(key => [key, '[secret]'])) }]],
    });
  });

  it('filters SHOW TABLES before applying maxRows without disclosing hidden names or counts', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [{ name: 'name', type: 'String' }],
        data: [{ name: 'hidden_prefix' }, { name: 'kiloclaw_events' }, { name: 'hidden_suffix' }],
      })
    );
    const result = await query({ sql: 'sHoW TABLES ;', maxRows: 1 }, fetchImpl);
    expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe('sHoW TABLES FORMAT JSON');
    expect(result.body).toMatchObject({
      status: 'ok',
      rows: [['kiloclaw_events']],
      rowCount: 1,
      truncated: false,
    });
  });

  it('scans nested queries without mistaking quoted keywords, escapes, or expression commas for syntax', async () => {
    const sql = String.raw`SELECT count() AS n FROM (
      SELECT blob1 AS "format", blob2 FROM "o11y_session_metrics"
      WHERE blob1 IN ('it''s JOIN ; --', 'it''s FORMAT /* */')
    ) AS src GROUP BY "format", blob2`;
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ meta: [{ name: 'n', type: 'UInt64' }], data: [] })
    );
    const result = await query({ sql }, fetchImpl);
    expect(result.body).toMatchObject({ status: 'ok', rowCount: 0, rows: [], truncated: false });
    expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe(
      sql.replace(
        "WHERE blob1 IN ('it''s JOIN ; --', 'it''s FORMAT /* */')",
        `WHERE ${TIMESTAMP_PREDICATE} AND (blob1 IN ('it''s JOIN ; --', 'it''s FORMAT /* */'))`
      ) + ' LIMIT 1001 FORMAT JSON'
    );
  });

  it.each([
    [
      'SELECT blob1 FROM o11y_api_metrics',
      10,
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 11 FORMAT JSON`,
    ],
    [
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5000',
      10,
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 11 FORMAT JSON`,
    ],
    [
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5',
      10,
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 5 FORMAT JSON`,
    ],
    [
      'SELECT blob1 FROM o11y_api_metrics LIMIT 2 BY blob1',
      10,
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 2 BY blob1 LIMIT 11 FORMAT JSON`,
    ],
    [
      'SELECT blob1 FROM (SELECT blob1 FROM o11y_api_metrics LIMIT 9999) AS src',
      10,
      `SELECT blob1 FROM (SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 9999) AS src LIMIT 11 FORMAT JSON`,
    ],
    [
      'SELECT blob1 FROM o11y_api_metrics LIMIT 99999999999999999999',
      10,
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 11 FORMAT JSON`,
    ],
  ])('applies the server-side LIMIT to %s', async (sql, maxRows, expectedBody) => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [{ name: 'blob1', type: 'String' }],
        data: [{ blob1: 'value' }],
      })
    );
    const result = await query({ sql, maxRows }, fetchImpl);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: 'ok', rows: [['value']], truncated: false });
    expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe(expectedBody);
    const events = await queryAuditEvents(env, config, 'analytics-engine', result.tokenId);
    for (const event of events) {
      expect(event.data.attributes.requestSha256).toBe(await sha256Hex(sql));
    }
  });

  it('caches repeated catalog and select responses per token and invalidates explicitly', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      if (body === 'SHOW TABLES FORMAT JSON') {
        return Response.json({
          meta: [{ name: 'name', type: 'String' }],
          data: [{ name: 'o11y_api_metrics' }],
        });
      }
      return Response.json({
        meta: [{ name: 'blob1', type: 'String' }],
        data: [{ blob1: 'value' }],
      });
    });
    const minted = await mintToken(fetchImpl);
    fetchImpl.mockClear();
    const run = async (
      body: unknown,
      token = minted.token,
      subject = minted.subject,
      secret?: NonNullable<Env['STS']>
    ) => {
      const response = await post(
        INTERNAL_READ_PROXY_PATHS.analyticsEngineSql,
        body,
        fetchImpl,
        token,
        secret,
        subject
      );
      const text = await response.text();
      return {
        status: response.status,
        body: InternalReadProxyAeSqlResultSchema.parse(JSON.parse(text)),
        cacheControl: response.headers.get('cache-control'),
      };
    };
    const catalog1 = await run({ sql: 'SHOW TABLES' });
    const catalog2 = await run({ sql: 'SHOW TABLES' });
    const select1 = await run({ sql: VALID_SQL });
    const select2 = await run({ sql: VALID_SQL });
    expect([catalog1.status, catalog2.status, select1.status, select2.status]).toEqual([
      200, 200, 200, 200,
    ]);
    expect(catalog2.body).toMatchObject({ status: 'ok', rows: [['o11y_api_metrics']] });
    expect(select2.body).toMatchObject({ status: 'ok', rows: [['value']] });
    expect(select1.cacheControl).toBe('no-store');
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const differentMaxRows = await run({ sql: VALID_SQL, maxRows: 10 });
    expect(differentMaxRows.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    fetchImpl.mockClear();
    const rotated = await run(
      { sql: VALID_SQL },
      minted.token,
      minted.subject,
      sts('fixture-ae-token-2')
    );
    expect(rotated.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    invalidateAnalyticsEngineCache();
    const afterInvalidate = await run({ sql: VALID_SQL });
    expect(afterInvalidate.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('reports per-request duration for cached catalog responses', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [{ name: 'name', type: 'String' }],
        data: [{ name: 'o11y_api_metrics' }],
      })
    );
    const minted = await mintToken(fetchImpl);
    fetchImpl.mockReset();
    let clock = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      fetchImpl.mockImplementationOnce(async () => {
        clock += 500;
        return Response.json({
          meta: [{ name: 'name', type: 'String' }],
          data: [{ name: 'o11y_api_metrics' }],
        });
      });
      const run = async () => {
        const response = await post(
          INTERNAL_READ_PROXY_PATHS.analyticsEngineSql,
          { sql: 'SHOW TABLES' },
          fetchImpl,
          minted.token,
          undefined,
          minted.subject
        );
        const text = await response.text();
        return {
          status: response.status,
          body: InternalReadProxyAeSqlResultSchema.parse(JSON.parse(text)),
        };
      };
      const first = await run();
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ status: 'ok', durationMs: 500 });
      const second = await run();
      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({ status: 'ok', durationMs: 0 });
    } finally {
      nowSpy.mockRestore();
    }
    const events = await queryAuditEvents(env, config, 'analytics-engine', minted.summary.tokenId);
    const durations = events
      .filter(event => event.type === 'ai.kilo.internal_read_proxy.query.executed')
      .map(event => event.data.attributes.durationMs);
    expect(durations).toEqual([500, 0]);
  });

  it('reports each coalesced request duration in its own response body', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ meta: [{ name: 'blob1', type: 'String' }], data: [] })
    );
    const minted = await mintToken(fetchImpl);
    fetchImpl.mockReset();
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>(resolve => {
      releaseFetch = resolve;
    });
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => {
      markFetchStarted = resolve;
    });
    fetchImpl.mockImplementation(async () => {
      markFetchStarted();
      await fetchGate;
      return Response.json({
        meta: [{ name: 'blob1', type: 'String' }],
        data: [{ blob1: 'value' }],
      });
    });
    let clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const executeFlightSpy = vi.spyOn(AnalyticsEngineResultCache.prototype, 'executeFlight');
      const run = async () => {
        const response = await post(
          INTERNAL_READ_PROXY_PATHS.analyticsEngineSql,
          { sql: VALID_SQL },
          fetchImpl,
          minted.token,
          undefined,
          minted.subject
        );
        const text = await response.text();
        return {
          status: response.status,
          body: InternalReadProxyAeSqlResultSchema.parse(JSON.parse(text)),
        };
      };
      const firstPromise = run();
      await fetchStarted;
      clock += 300;
      const secondPromise = run();
      for (let attempt = 0; attempt < 100 && executeFlightSpy.mock.calls.length < 2; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      expect(executeFlightSpy.mock.calls).toHaveLength(2);
      clock += 200;
      releaseFetch();
      const [first, second] = await Promise.all([firstPromise, secondPromise]);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ status: 'ok', durationMs: 500 });
      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({ status: 'ok', durationMs: 200 });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('keeps a streamed response read alive while a longer-deadline waiter remains', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ meta: [{ name: 'blob1', type: 'String' }], data: [] })
    );
    const minted = await mintToken(fetchImpl);
    fetchImpl.mockReset();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => {
      markFetchStarted = resolve;
    });
    fetchImpl.mockImplementation(async () => {
      markFetchStarted();
      return new Response(stream);
    });
    const run = async (timeoutMs: number) => {
      const response = await post(
        INTERNAL_READ_PROXY_PATHS.analyticsEngineSql,
        { sql: VALID_SQL, timeoutMs },
        fetchImpl,
        minted.token,
        undefined,
        minted.subject
      );
      const text = await response.text();
      return {
        status: response.status,
        body: InternalReadProxyAeSqlResultSchema.parse(JSON.parse(text)),
      };
    };
    const firstPromise = run(1_000);
    const secondPromise = run(3_000);
    await fetchStarted;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await new Promise(resolve => setTimeout(resolve, 100));
    const first = await firstPromise;
    expect(first.status).toBe(408);
    expect(first.body).toEqual({ status: 'timeout' });
    if (controller === undefined) throw new Error('upstream stream was not opened');
    controller.enqueue(
      new TextEncoder().encode(
        JSON.stringify({
          meta: [{ name: 'blob1', type: 'String' }],
          data: [{ blob1: 'value' }],
        })
      )
    );
    controller.close();
    const second = await secondPromise;
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ status: 'ok', rows: [['value']] });
  });

  it('does not cache upstream failures', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response('private backend details', { status: 500 })
    );
    const minted = await mintToken(fetchImpl);
    fetchImpl.mockClear();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await post(
        INTERNAL_READ_PROXY_PATHS.analyticsEngineSql,
        { sql: VALID_SQL },
        fetchImpl,
        minted.token,
        undefined,
        minted.subject
      );
      expect(response.status).not.toBe(200);
      await response.text();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('defaults omitted maxRows to the shared result-row bound', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [{ name: 'blob1', type: 'String' }],
        data: [{ blob1: 'value' }],
      })
    );
    const result = await query({ sql: VALID_SQL }, fetchImpl);
    expect(result.status).toBe(200);
    expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe(
      `${VALID_SQL} WHERE ${TIMESTAMP_PREDICATE} LIMIT ${INTERNAL_READ_PROXY_MAX_RESULT_ROWS + 1} FORMAT JSON`
    );
  });

  it('derives the omitted maxRows default from the shared result-row constant', async () => {
    const driftedLimit = 7;
    const originalLimit = mockContractState.maxResultRows;
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [{ name: 'blob1', type: 'String' }],
        data: [{ blob1: 'value' }],
      })
    );
    mockContractState.maxResultRows = driftedLimit;
    try {
      const result = await query({ sql: VALID_SQL }, fetchImpl);
      expect(result.status).toBe(200);
      expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe(
        `${VALID_SQL} WHERE ${TIMESTAMP_PREDICATE} LIMIT ${driftedLimit + 1} FORMAT JSON`
      );
    } finally {
      mockContractState.maxResultRows = originalLimit;
    }
  });

  it('assembles a byte-identical JSON body for repeated non-ASCII redacted cells', async () => {
    const note = 'café 😀 reader@example.test 192.0.2.17';
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [{ name: 'note', type: 'String' }],
        data: [{ note }, { note }, { note }],
      })
    );
    const result = await query({ sql: VALID_SQL }, fetchImpl);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'ok',
      rows: [['café 😀 [email] [ip]'], ['café 😀 [email] [ip]'], ['café 😀 [email] [ip]']],
      rowCount: 3,
    });
    const events = await queryAuditEvents(env, config, 'analytics-engine', result.tokenId);
    const executed = events.find(
      event => event.type === 'ai.kilo.internal_read_proxy.query.executed'
    );
    expect(executed?.data.attributes.bytesOut).toBe(result.bytes);
  });

  it.each([
    'SELECT * FROM other_dataset',
    'SELECT * FROM o11y_api_metrics JOIN other_dataset ON 1 = 1',
    'SELECT * FROM o11y_api_metrics AS api, other_dataset',
    'SELECT * FROM o11y_api_metrics AS WHERE, other_dataset',
    'SELECT * FROM (SELECT * FROM other_dataset) AS nested',
    'SELECT * FROM (other_dataset)',
    'SELECT * FROM system.tables',
    'SELECT * FROM o11y_api_metrics.other_dataset',
    'SELECT * FROM `other_dataset`',
    'SELECT * FROM "other_dataset"',
    "SELECT * FROM url('https://example.test/data')",
    'SELECT * FROM o11y_api_metrics()',
    'SELECT * FROM o11y_api_metrics WHERE blob1 IN other_dataset',
    'SELECT 1FROM secret_ds',
    'SELECT 1UNION SELECT 1',
    'SELECT 1FORMAT JSON',
    'SELECT 1 FORMAT CSV',
    'SELECT 1 -- comment',
    'SELECT /* comment */ 1',
    'SELECT 1 # comment',
    'SELECT 1; SELECT 2',
    'SELECT 1;;',
    'INSERT INTO o11y_api_metrics VALUES (1)',
    'DROP TABLE o11y_api_metrics',
    "SHOW TABLES LIKE 'o11y%'",
    `SELECT '${['kilo', 'irp', 'placeholder'].join('_')}'`,
    `SELECT '${['xaat', 'placeholder'].join('-')}'`,
    `SELECT '${['xapt', 'placeholder'].join('-')}'`,
    `SELECT '${['sntrys', 'placeholder'].join('_')}'`,
    `SELECT '${['sntryu', 'placeholder'].join('_')}'`,
    `SELECT '${['kilo', 'pat', 'placeholder'].join('_')}'`,
    `SELECT '${['kilo', 'bot', 'placeholder'].join('_')}'`,
    `SELECT '${['phx', 'placeholder'].join('_')}'`,
    `SELECT '${['postgres:', '//example.test'].join('')}'`,
  ])('refuses disallowed SQL without dispatching upstream (case %#)', async sql => {
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await query({ sql }, fetchImpl);
    expect(result.status).toBe(400);
    expect(result.body.status).toBe('invalid_request');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns not_configured when the STS bundle lacks the credential', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await query({ sql: VALID_SQL }, fetchImpl, sts(null));
    expect(result.status).toBe(503);
    expect(result.body).toEqual({ status: 'not_configured' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not disclose upstream errors or redirects', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ meta: [{ name: 'value', type: 'String' }], data: [] }), {
          status: 302,
          headers: { location: 'https://redirect.example.test' },
        })
    );
    const result = await query({ sql: VALID_SQL }, fetchImpl);
    expect(result.status).toBe(503);
    expect(result.body).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects upstream results wider than the Analytics Engine response contract', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: Array.from({ length: 201 }, (_, index) => ({ name: `v${index}`, type: 'UInt64' })),
        data: [],
      })
    );
    const result = await query({ sql: VALID_SQL }, fetchImpl);
    expect(result.status).toBe(503);
    expect(result.body).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
  });

  it('emits bounded structured failure logs for each non-timeout failure mode', async () => {
    const sql = `SELECT blob1 FROM o11y_api_metrics WHERE blob1 = 'private-sql-marker'`;
    const processingError = new Error('private-message-marker');
    processingError.name = 'ProcessingFailure';
    const cases: Array<{
      reason: string;
      error?: string;
      queryKind: 'select' | 'catalog';
      sql: string;
      respond: () => Promise<Response>;
    }> = [
      {
        reason: 'fetch_error',
        error: 'TypeError',
        queryKind: 'select',
        sql,
        respond: async () => {
          throw new TypeError('private-message-marker upstream failed');
        },
      },
      {
        reason: 'body_read_failed',
        queryKind: 'select',
        sql,
        respond: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error('private-message-marker stream failed'));
              },
            })
          ),
      },
      {
        reason: 'invalid_utf8',
        error: 'TypeError',
        queryKind: 'select',
        sql,
        respond: async () => new Response(new Uint8Array([0xff, 0xfe])),
      },
      {
        reason: 'invalid_json',
        error: 'SyntaxError',
        queryKind: 'select',
        sql,
        respond: async () => new Response('private-body-marker{'),
      },
      {
        reason: 'schema_mismatch',
        queryKind: 'select',
        sql,
        respond: async () => Response.json({ meta: 'private-column', data: [] }),
      },
      {
        reason: 'duplicate_columns',
        queryKind: 'select',
        sql,
        respond: async () =>
          Response.json({
            meta: [
              { name: 'private-column', type: 'String' },
              { name: 'private-column', type: 'String' },
            ],
            data: [],
          }),
      },
      {
        reason: 'invalid_catalog_shape',
        queryKind: 'catalog',
        sql: 'SHOW TABLES',
        respond: async () =>
          Response.json({
            meta: [
              { name: 'private-column-a', type: 'String' },
              { name: 'private-column-b', type: 'String' },
            ],
            data: [],
          }),
      },
      {
        reason: 'missing_row_column',
        queryKind: 'select',
        sql,
        respond: async () =>
          Response.json({
            meta: [{ name: 'private-column', type: 'String' }],
            data: [{ other: 'private-cell' }],
          }),
      },
      {
        reason: 'processing_error',
        error: 'ProcessingFailure',
        queryKind: 'select',
        sql,
        respond: async () => {
          const response = Object.defineProperty({}, 'ok', {
            get() {
              throw processingError;
            },
          });
          return response as unknown as Response;
        },
      },
    ];

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const testCase of cases) {
        errorSpy.mockClear();
        const fetchImpl = vi.fn<typeof fetch>(testCase.respond);
        const result = await query({ sql: testCase.sql, timeoutMs: 1_000 }, fetchImpl);
        expect(result.status).toBe(503);
        expect(result.body).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
        const logs = errorSpy.mock.calls.flatMap(([message]) => {
          if (typeof message !== 'string') return [];
          try {
            const record = JSON.parse(message) as { event?: unknown };
            return record.event === 'irp.analytics_engine.query_failed' ? [record] : [];
          } catch {
            return [];
          }
        });
        expect(logs).toHaveLength(1);
        expect(logs[0]).toEqual({
          event: 'irp.analytics_engine.query_failed',
          service: 'analytics-engine',
          operation: 'sql',
          queryKind: testCase.queryKind,
          reason: testCase.reason,
          ...(testCase.error === undefined ? {} : { error: testCase.error }),
        });
        const serialized = JSON.stringify(logs);
        for (const forbidden of [
          UPSTREAM_TOKEN,
          'private-sql-marker',
          'private-message-marker',
          'private-body-marker',
          'private-column',
          'private-cell',
        ]) {
          expect(serialized).not.toContain(forbidden);
        }
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('does not emit query failure logs when the upstream deadline times out', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const signal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('private-message-marker')), {
          once: true,
        });
      });
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await query({ sql: VALID_SQL, timeoutMs: 1_000 }, fetchImpl);
      expect(result.status).toBe(408);
      expect(result.body).toEqual({ status: 'timeout' });
      const failureLogs = errorSpy.mock.calls.filter(([message]) => {
        if (typeof message !== 'string') return false;
        try {
          return JSON.parse(message).event === 'irp.analytics_engine.query_failed';
        } catch {
          return false;
        }
      });
      expect(failureLogs).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('returns 408 when the upstream deadline aborts a pending fetch', async () => {
    const deadlineError = new DOMException('deadline', 'TimeoutError');
    const timeoutMs = 1_000;
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    let requestSignal: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe(AE_SQL_URL);
      requestSignal = init?.signal;
      const signal = init?.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(deadlineError), { once: true });
      });
    });
    try {
      const result = await query({ sql: VALID_SQL, timeoutMs }, fetchImpl);
      // The clearable controller signal replaced the native timeout signal for this bound.
      expect(timeout).not.toHaveBeenCalledWith(timeoutMs);
      expect(requestSignal?.aborted).toBe(true);
      expect(result.status).toBe(408);
      expect(result.body).toEqual({ status: 'timeout' });
    } finally {
      timeout.mockRestore();
    }
  });

  it('cancels a streamed upstream response beyond 2 MiB', async () => {
    const cancel = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(MAX_BYTES));
              controller.enqueue(new Uint8Array(1));
            },
            cancel,
          })
        )
    );
    const result = await query({ sql: VALID_SQL }, fetchImpl);
    expect(result.status).toBe(502);
    expect(result.body).toEqual({ status: 'response_too_large' });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('refuses a response that grows beyond 2 MiB during redaction', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [{ name: 'blob1', type: 'String' }],
        data: [{ blob1: '?key=x '.repeat(190_000) }],
      })
    );
    const result = await query({ sql: VALID_SQL }, fetchImpl);
    expect(result.status).toBe(502);
    expect(result.body).toEqual({ status: 'response_too_large' });
  });

  it('accepts exactly 2 MiB of UTF-8 and rejects one byte or a partial code point beyond', () => {
    const exact = new BoundedUtf8Writer(MAX_BYTES, 1);
    expect(exact.write('a'.repeat(MAX_BYTES))).toBe(true);
    expect(exact.byteLength).toBe(MAX_BYTES);
    expect(exact.finish().byteLength).toBe(MAX_BYTES);
    expect(exact.finish()[MAX_BYTES - 1]).toBe(0x61);

    const oneByteOver = new BoundedUtf8Writer(MAX_BYTES, 1);
    expect(oneByteOver.write('a'.repeat(MAX_BYTES + 1))).toBe(false);
    expect(oneByteOver.byteLength).toBeLessThanOrEqual(MAX_BYTES);

    const oneByteAppended = new BoundedUtf8Writer(MAX_BYTES, 1024);
    expect(oneByteAppended.write('a'.repeat(MAX_BYTES))).toBe(true);
    expect(oneByteAppended.write('b')).toBe(false);
    expect(oneByteAppended.byteLength).toBe(MAX_BYTES);

    const exactMultiByte = new BoundedUtf8Writer(MAX_BYTES, 1);
    expect(exactMultiByte.write('a'.repeat(MAX_BYTES - 4))).toBe(true);
    expect(exactMultiByte.write('😀')).toBe(true);
    expect(exactMultiByte.byteLength).toBe(MAX_BYTES);
    expect(new TextDecoder().decode(exactMultiByte.finish().subarray(MAX_BYTES - 4))).toBe('😀');

    const partialMultiByte = new BoundedUtf8Writer(MAX_BYTES, 1024);
    expect(partialMultiByte.write('a'.repeat(MAX_BYTES - 3))).toBe(true);
    expect(partialMultiByte.write('😀')).toBe(false);
    expect(partialMultiByte.byteLength).toBe(MAX_BYTES - 3);
  });

  it('grows a bounded writer for multi-byte text without corrupting surrogate pairs', () => {
    const writer = new BoundedUtf8Writer(MAX_BYTES, 4);
    const text = 'café 😀 '.repeat(100);
    expect(writer.write(text)).toBe(true);
    expect(new TextDecoder().decode(writer.finish())).toBe(text);
    expect(writer.byteLength).toBe(new TextEncoder().encode(text).byteLength);
  });

  it('keeps encoded output byte-identical for lone surrogate values', async () => {
    const lone = 'before\ud800after';
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [{ name: 'blob1', type: 'String' }],
        data: [{ blob1: lone }],
      })
    );
    const result = await query({ sql: VALID_SQL }, fetchImpl);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: 'ok', rows: [[lone]], rowCount: 1 });
  });

  it('redacts suffixed email text in Analytics Engine dimensions without losing surrounding markers', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [{ name: 'blob1', type: 'String' }],
        data: [
          {
            blob1:
              'person@example.com-note person@example.com-retry.2 person@example.com123 person@example.भारत person@example.xn--p1ai',
          },
        ],
      })
    );
    const result = await query({ sql: VALID_SQL }, fetchImpl);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      rows: [['[email]-note [email]-retry.2 [email]123 [email] [email]']],
    });
  });

  it('runs the IPv4 redaction pass at most once per dot-and-digit string and never for dot-only strings', async () => {
    const ipv4Source = String.raw`(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])`;
    const shortWithIp = 'client 198.51.100.7';
    const longWithIp = `${'a'.repeat(260)} 198.51.100.8`;
    const shortDotOnly = 'release.alpha.beta';
    const longDotOnly = `${'b'.repeat(260)}.release`;
    const repeated = '10.20.30.40';
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        meta: [
          { name: 'blob1', type: 'String' },
          { name: 'blob2', type: 'String' },
          { name: 'blob3', type: 'String' },
          { name: 'blob4', type: 'String' },
          { name: 'blob5', type: 'String' },
        ],
        data: [
          {
            blob1: shortWithIp,
            blob2: longWithIp,
            blob3: shortDotOnly,
            blob4: longDotOnly,
            blob5: repeated,
          },
          {
            blob1: shortWithIp,
            blob2: longWithIp,
            blob3: shortDotOnly,
            blob4: longDotOnly,
            blob5: repeated,
          },
        ],
      })
    );

    let ipv4Passes = 0;
    const originalReplace = String.prototype.replace;
    const replaceSpy = vi.spyOn(String.prototype, 'replace').mockImplementation(function (
      this: string,
      search: string | RegExp,
      replacement: string | ((...args: never[]) => string)
    ) {
      if (search instanceof RegExp && search.source === ipv4Source) ipv4Passes += 1;
      return Reflect.apply(originalReplace, this, [search, replacement]) as string;
    } as typeof String.prototype.replace);
    try {
      const result = await query({ sql: VALID_SQL }, fetchImpl);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        status: 'ok',
        // Memoized cells repeat the same redacted output.
        rows: [
          ['client [ip]', `${'a'.repeat(260)} [ip]`, shortDotOnly, longDotOnly, '[ip]'],
          ['client [ip]', `${'a'.repeat(260)} [ip]`, shortDotOnly, longDotOnly, '[ip]'],
        ],
      });
    } finally {
      replaceSpy.mockRestore();
    }
    // All three unique dot+digit strings run one pass on the first row and hit the per-query memo
    // on the second row, while dot-only strings never invoke the IPv4 regex at all.
    expect(ipv4Passes).toBe(3);
  });

  it('rejects backslash escapes inside quoted tokens in Analytics Engine SQL', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await query(
      { sql: "SELECT blob1 FROM o11y_api_metrics WHERE blob1 = 'a\\''" },
      fetchImpl
    );
    expect(result.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects non-simple LIMIT and standalone OFFSET instead of sending them uncapped', async () => {
    for (const sql of [
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5000 - 4990',
      'SELECT blob1 FROM o11y_api_metrics LIMIT 1000000, 10',
      'SELECT blob1 FROM o11y_api_metrics OFFSET 10',
    ]) {
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        Response.json({ meta: [{ name: 'blob1', type: 'String' }], data: [] })
      );
      const res = await query({ sql, maxRows: 100 }, fetchImpl);
      expect(res.status, sql).toBe(400);
      expect(fetchImpl, sql).not.toHaveBeenCalled();
    }
    // `LIMIT n OFFSET m BY …` keeps its per-group cap and gains a global row cap.
    const bySql = 'SELECT blob1 FROM o11y_api_metrics LIMIT 5000 OFFSET 0 BY blob1';
    const byFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ meta: [{ name: 'blob1', type: 'String' }], data: [] })
    );
    const byRes = await query({ sql: bySql, maxRows: 100 }, byFetch);
    expect(byRes.status).toBe(200);
    expect(byFetch.mock.calls[0]?.[1]?.body).toBe(
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 5000 OFFSET 0 BY blob1 LIMIT 101 FORMAT JSON`
    );
    // Simple `LIMIT n OFFSET m` still clamps `n` safely.
    const fetchOffset = vi.fn<typeof fetch>(async () =>
      Response.json({ meta: [{ name: 'blob1', type: 'String' }], data: [] })
    );
    const clamped = await query(
      { sql: 'SELECT blob1 FROM o11y_api_metrics LIMIT 5000 OFFSET 5', maxRows: 100 },
      fetchOffset
    );
    expect(clamped.status).toBe(200);
    expect(fetchOffset.mock.calls[0]?.[1]?.body).toBe(
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 101 OFFSET 5 FORMAT JSON`
    );
  });

  it.each([
    [
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5000 BY blob1 LIMIT 50',
      100,
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 5000 BY blob1 LIMIT 50 FORMAT JSON`,
    ],
    [
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5000 BY blob1 LIMIT 5000',
      100,
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 5000 BY blob1 LIMIT 101 FORMAT JSON`,
    ],
    [
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5000 OFFSET 10 BY blob1 LIMIT 5000 OFFSET 5',
      100,
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 5000 OFFSET 10 BY blob1 LIMIT 101 OFFSET 5 FORMAT JSON`,
    ],
    [
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5000 OFFSET 10000',
      100,
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 101 OFFSET 10000 FORMAT JSON`,
    ],
    [
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5000 OFFSET 10000 BY blob1',
      100,
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 5000 OFFSET 10000 BY blob1 LIMIT 101 FORMAT JSON`,
    ],
  ])('bounds LIMIT BY and top-level OFFSET queries: %s', async (sql, maxRows, expectedBody) => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ meta: [{ name: 'blob1', type: 'String' }], data: [] })
    );
    const result = await query({ sql, maxRows }, fetchImpl);
    expect(result.status).toBe(200);
    expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe(expectedBody);
  });

  it('rejects excessive or malformed top-level OFFSET and duplicate LIMIT clauses', async () => {
    for (const sql of [
      'SELECT blob1 FROM o11y_api_metrics LIMIT 10 OFFSET 10001',
      'SELECT blob1 FROM o11y_api_metrics LIMIT 10 OFFSET 99999999999999999999',
      'SELECT blob1 FROM o11y_api_metrics LIMIT 10 OFFSET 10001 BY blob1',
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5000 BY blob1 OFFSET 10',
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5000 BY blob1 LIMIT 10 OFFSET 10001',
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5 LIMIT 10',
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5 BY blob1 LIMIT 10 BY blob1',
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5 BY blob1 LIMIT 10 LIMIT 20',
      'SELECT blob1 FROM o11y_api_metrics LIMIT 5 OFFSET 1 LIMIT 10',
    ]) {
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        Response.json({ meta: [{ name: 'blob1', type: 'String' }], data: [] })
      );
      const res = await query({ sql, maxRows: 100 }, fetchImpl);
      expect(res.status, sql).toBe(400);
      expect(fetchImpl, sql).not.toHaveBeenCalled();
    }
  });
});

describe('Analytics Engine SQL timestamp bounding', () => {
  const apply = (sql: string, maxRows = 100): string | null => {
    const guarded = guardAeSql(sql);
    return guarded === null ? null : applyAeLimit(guarded, maxRows);
  };

  it('injects the default predicate only for allowlisted dataset SELECT blocks', () => {
    expect(apply('SELECT blob1 FROM o11y_api_metrics')).toBe(
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 101`
    );
    expect(apply('SELECT 1')).toBe('SELECT 1 LIMIT 101');
    expect(apply('SHOW TABLES')).toBe('SHOW TABLES');
    expect(apply('SELECT blob1 FROM o11y_api_metrics ORDER BY timestamp DESC LIMIT 5')).toBe(
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} ORDER BY timestamp DESC LIMIT 5`
    );
  });

  it('parenthesizes unbounded WHERE expressions and rejects bypass-shaped predicates', () => {
    const cases = [
      'SELECT blob1 FROM o11y_api_metrics WHERE timestamp < NOW() LIMIT 5',
      "SELECT blob1 FROM o11y_api_metrics WHERE timestamp >= NOW() OR blob1 = 'x' LIMIT 5",
      'SELECT blob1 FROM o11y_api_metrics WHERE NOT timestamp >= NOW() LIMIT 5',
      "SELECT blob1 FROM o11y_api_metrics WHERE blob1 = 'timestamp >= NOW()' LIMIT 5",
      'SELECT blob1 FROM o11y_api_metrics WHERE timestamp >= timestamp LIMIT 5',
    ];
    for (const sql of cases) {
      const existing = sql.slice(sql.indexOf('WHERE ') + 6, -' LIMIT 5'.length);
      expect(apply(sql), sql).toBe(
        sql.replace(`WHERE ${existing}`, `WHERE ${TIMESTAMP_PREDICATE} AND (${existing})`)
      );
    }
  });

  it('treats qualified clause keywords as identifiers rather than clause boundaries', () => {
    const bypass =
      "SELECT blob1 FROM o11y_api_metrics AS x WHERE timestamp >= NOW() AND x.window = 'a' OR blob1 = 'old' LIMIT 5";
    expect(apply(bypass)).toBe(
      `SELECT blob1 FROM o11y_api_metrics AS x WHERE ${TIMESTAMP_PREDICATE} AND (timestamp >= NOW() AND x.window = 'a' OR blob1 = 'old') LIMIT 5`
    );

    const qualifiedWhere =
      "SELECT blob1 FROM o11y_api_metrics AS x WHERE x.window = 'a' AND x.qualify = 'b' LIMIT 5";
    expect(apply(qualifiedWhere)).toBe(
      `SELECT blob1 FROM o11y_api_metrics AS x WHERE ${TIMESTAMP_PREDICATE} AND (x.window = 'a' AND x.qualify = 'b') LIMIT 5`
    );

    const qualifiedSelect = 'SELECT x.qualify, x.window FROM o11y_api_metrics AS x LIMIT 5';
    expect(apply(qualifiedSelect)).toBe(
      `SELECT x.qualify, x.window FROM o11y_api_metrics AS x WHERE ${TIMESTAMP_PREDICATE} LIMIT 5`
    );

    const aliasKeyword = 'SELECT blob1 AS window FROM o11y_api_metrics LIMIT 5';
    expect(apply(aliasKeyword)).toBe(
      `SELECT blob1 AS window FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 5`
    );

    const qualifiedAs = 'SELECT x.as FROM o11y_api_metrics AS x LIMIT 5';
    expect(apply(qualifiedAs)).toBe(
      `SELECT x.as FROM o11y_api_metrics AS x WHERE ${TIMESTAMP_PREDICATE} LIMIT 5`
    );
    expect(
      guardAeSql('SELECT x.as FROM o11y_api_metrics AS x WHERE x.as UNION SELECT 1')
    ).toBeNull();
  });

  it('treats an unquoted alias named as as an identifier rather than an AS keyword', () => {
    expect(guardAeSql('SELECT blob1 AS as FROM hidden_dataset')).toBeNull();
    expect(
      guardAeSql('SELECT * FROM o11y_api_metrics AS as JOIN hidden_dataset AS h ON 1=1')
    ).toBeNull();
    expect(
      guardAeSql('SELECT 1 AS as UNION ALL SELECT blob1 AS as FROM hidden_dataset')
    ).toBeNull();
    expect(guardAeSql('SELECT as FROM hidden_dataset')).toBeNull();

    const aliased = guardAeSql('SELECT blob1 AS as FROM o11y_api_metrics LIMIT 5');
    expect(aliased?.kind).toBe('select');
    expect(aliased?.target).toBe('o11y_api_metrics');
    expect(apply('SELECT blob1 AS as FROM o11y_api_metrics LIMIT 5')).toBe(
      `SELECT blob1 AS as FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} LIMIT 5`
    );
    expect(apply('SELECT blob1 AS as FROM o11y_api_metrics WHERE timestamp >= NOW() LIMIT 5')).toBe(
      'SELECT blob1 AS as FROM o11y_api_metrics WHERE timestamp >= NOW() LIMIT 5'
    );
    expect(
      apply('SELECT blob1 FROM o11y_api_metrics WHERE timestamp >= NOW() AND as OR 1=1 LIMIT 5')
    ).toBe(
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} AND (timestamp >= NOW() AND as OR 1=1) LIMIT 5`
    );
  });

  it('detects top-level OR after qualified identifiers named case or end', () => {
    const sql =
      "SELECT a.blob1 FROM o11y_api_metrics AS a JOIN (SELECT 'x' AS `case`) AS x ON 1 = 1 WHERE a.timestamp >= NOW() AND x.case = 'x' OR a.blob1 = 'old' LIMIT 5";
    expect(apply(sql)).toBe(
      `SELECT a.blob1 FROM o11y_api_metrics AS a JOIN (SELECT 'x' AS \`case\`) AS x ON 1 = 1 WHERE a.timestamp >= NOW() - INTERVAL '7' DAY AND (a.timestamp >= NOW() AND x.case = 'x' OR a.blob1 = 'old') LIMIT 5`
    );

    const withEnd =
      "SELECT a.blob1 FROM o11y_api_metrics AS a WHERE CASE WHEN a.end = 'x' AND a.timestamp >= NOW() THEN 1 ELSE 0 END = 1 LIMIT 5";
    expect(apply(withEnd)).toContain(`WHERE ${TIMESTAMP_PREDICATE} AND (`);
  });

  it('does not accept a timestamp-derived SELECT alias as an independent lower bound', () => {
    const sql = 'SELECT timestamp AS ts FROM o11y_api_metrics WHERE timestamp >= ts LIMIT 5';
    expect(apply(sql)).toBe(
      `SELECT timestamp AS ts FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} AND (timestamp >= ts) LIMIT 5`
    );

    const chained =
      'SELECT timestamp AS ts AS later FROM o11y_api_metrics WHERE timestamp >= later LIMIT 5';
    expect(apply(chained)).toBe(
      `SELECT timestamp AS ts AS later FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} AND (timestamp >= later) LIMIT 5`
    );

    const unrelated = 'SELECT blob1 AS ts FROM o11y_api_metrics WHERE timestamp >= ts LIMIT 5';
    expect(apply(unrelated)).toBe(unrelated);
  });

  it('bounds WHERE before QUALIFY and WINDOW clauses', () => {
    const qualify =
      "SELECT blob1 FROM o11y_api_metrics WHERE blob1 = 'x' QUALIFY row_number() OVER () = 1 LIMIT 5";
    expect(apply(qualify)).toBe(
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} AND (blob1 = 'x') QUALIFY row_number() OVER () = 1 LIMIT 5`
    );

    const window =
      "SELECT blob1 FROM o11y_api_metrics WHERE blob1 = 'x' WINDOW w AS (PARTITION BY blob1) LIMIT 5";
    const expectedWindow = `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} AND (blob1 = 'x') WINDOW w AS (PARTITION BY blob1) LIMIT 5`;
    expect(apply(window)).toBe(expectedWindow);

    const windowOnly =
      'SELECT blob1 FROM o11y_api_metrics WINDOW w AS (PARTITION BY blob1) LIMIT 5';
    expect(apply(windowOnly)).toBe(
      `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} WINDOW w AS (PARTITION BY blob1) LIMIT 5`
    );
  });

  it('keeps explicit lower bounds and flipped or BETWEEN forms without rewriting', () => {
    const cases = [
      "SELECT blob1 FROM o11y_api_metrics WHERE timestamp >= NOW() - INTERVAL '30' DAY LIMIT 5",
      'SELECT blob1 FROM o11y_api_metrics WHERE NOW() <= timestamp LIMIT 5',
      "SELECT blob1 FROM o11y_api_metrics WHERE timestamp BETWEEN NOW() - INTERVAL '7' DAY AND NOW() LIMIT 5",
      "SELECT blob1 FROM o11y_api_metrics WHERE blob2 = 'x' AND timestamp > toDateTime('2024-01-01') LIMIT 5",
    ];
    for (const sql of cases) {
      expect(apply(sql), sql).toBe(sql);
    }
  });

  it('bounds every allowlisted dataset relation when multiple tables are referenced', () => {
    const sql =
      'SELECT a.blob1 FROM o11y_api_metrics AS a JOIN o11y_session_metrics AS b ON a.blob1 = b.blob1 LIMIT 5';
    expect(apply(sql)).toBe(
      `SELECT a.blob1 FROM o11y_api_metrics AS a JOIN o11y_session_metrics AS b ON a.blob1 = b.blob1 WHERE ${aeTimestampPredicate('a')} AND ${aeTimestampPredicate('b')} LIMIT 5`
    );

    const asof =
      'SELECT a.blob1 FROM o11y_api_metrics AS a ASOF JOIN o11y_session_metrics AS b ON a.blob1 = b.blob1 LIMIT 5';
    expect(apply(asof)).toBe(
      asof.replace(
        ' LIMIT 5',
        ` WHERE ${aeTimestampPredicate('a')} AND ${aeTimestampPredicate('b')} LIMIT 5`
      )
    );

    const unaliased =
      'SELECT blob1 FROM o11y_api_metrics ASOF JOIN o11y_session_metrics USING blob1 LIMIT 5';
    expect(apply(unaliased)).toBe(
      unaliased.replace(
        ' LIMIT 5',
        ` WHERE ${aeTimestampPredicate('o11y_api_metrics')} AND ${aeTimestampPredicate('o11y_session_metrics')} LIMIT 5`
      )
    );
  });

  it('requires each multi-table lower bound to match the relation it would leave unbounded', () => {
    const sql =
      'SELECT a.blob1 FROM o11y_api_metrics AS a JOIN o11y_session_metrics AS b ON a.blob1 = b.blob1 WHERE b.timestamp >= NOW() LIMIT 5';
    expect(apply(sql)).toBe(
      `SELECT a.blob1 FROM o11y_api_metrics AS a JOIN o11y_session_metrics AS b ON a.blob1 = b.blob1 WHERE a.timestamp >= NOW() - INTERVAL '7' DAY AND (b.timestamp >= NOW()) LIMIT 5`
    );

    const both =
      'SELECT a.blob1 FROM o11y_api_metrics AS a JOIN o11y_session_metrics AS b ON a.blob1 = b.blob1 WHERE a.timestamp >= NOW() AND b.timestamp >= NOW() LIMIT 5';
    expect(apply(both)).toBe(both);
  });

  it('re-emits quoted table aliases verbatim instead of splicing their contents into predicates', () => {
    const quoted = '`1=1 OR b`';
    const sql = `SELECT ${quoted}.blob1 FROM o11y_api_metrics AS ${quoted} JOIN o11y_session_metrics AS b ON ${quoted}.blob1 = b.blob1 LIMIT 5`;
    expect(aeTimestampPredicate(quoted)).toBe(`\`1=1 OR b\`.${DEFAULT_AE_TIMESTAMP_PREDICATE}`);
    expect(apply(sql)).toBe(
      `SELECT ${quoted}.blob1 FROM o11y_api_metrics AS ${quoted} JOIN o11y_session_metrics AS b ON ${quoted}.blob1 = b.blob1 WHERE ${aeTimestampPredicate(quoted)} AND ${aeTimestampPredicate('b')} LIMIT 5`
    );
  });

  it('recognizes parenthesized timestamp references on either side of a comparison', () => {
    const cases = [
      "SELECT blob1 FROM o11y_api_metrics WHERE (timestamp) >= NOW() - INTERVAL '30' DAY LIMIT 5",
      'SELECT blob1 FROM o11y_api_metrics WHERE NOW() <= (timestamp) LIMIT 5',
      `SELECT blob1 FROM o11y_api_metrics WHERE ${'('.repeat(2000)}timestamp >= NOW() - INTERVAL '30' DAY${')'.repeat(2000)} LIMIT 5`,
    ];
    for (const sql of cases) expect(apply(sql), sql.slice(0, 80)).toBe(sql);
  });

  it('does not treat timestamp comparisons inside CASE or wrapped operands as explicit bounds', () => {
    const whereCases = [
      "CASE WHEN blob1 = 'x' AND timestamp >= NOW() THEN 1 ELSE 1 END",
      'timestamp >= if(1, timestamp, timestamp)',
      'timestamp BETWEEN if(1, timestamp, timestamp) AND NOW()',
      'timestamp >= NOW() IS NOT NULL',
      'timestamp >= NOW() = 1',
      'timestamp != NOW()',
      'NOW() != timestamp',
    ];
    for (const expression of whereCases) {
      const sql = `SELECT blob1 FROM o11y_api_metrics WHERE ${expression} LIMIT 5`;
      expect(apply(sql), expression).toBe(
        `SELECT blob1 FROM o11y_api_metrics WHERE ${TIMESTAMP_PREDICATE} AND (${expression}) LIMIT 5`
      );
    }
  });

  it('respects timestamp lower bounds in PREWHERE', () => {
    const prewhereOnly =
      "SELECT blob1 FROM o11y_api_metrics PREWHERE timestamp >= NOW() - INTERVAL '30' DAY LIMIT 5";
    expect(apply(prewhereOnly)).toBe(prewhereOnly);

    const withWhere =
      "SELECT blob1 FROM o11y_api_metrics PREWHERE timestamp >= NOW() - INTERVAL '30' DAY WHERE blob1 = 'x' LIMIT 5";
    expect(apply(withWhere)).toBe(withWhere);

    const unboundedPrewhere = "SELECT blob1 FROM o11y_api_metrics PREWHERE blob1 = 'x' LIMIT 5";
    expect(apply(unboundedPrewhere)).toBe(
      `SELECT blob1 FROM o11y_api_metrics PREWHERE blob1 = 'x' WHERE ${TIMESTAMP_PREDICATE} LIMIT 5`
    );
  });

  it('rejects empty WHERE and PREWHERE clauses', () => {
    expect(guardAeSql('SELECT blob1 FROM o11y_api_metrics WHERE')).toBeNull();
    expect(guardAeSql('SELECT blob1 FROM o11y_api_metrics WHERE GROUP BY blob1')).toBeNull();
    expect(guardAeSql('SELECT blob1 FROM o11y_api_metrics PREWHERE')).toBeNull();
    expect(guardAeSql('SELECT 1 WHERE')).toBeNull();
  });

  it('keeps normalized and preview SQL derived from the caller SQL', () => {
    const sql = "SELECT blob1 FROM o11y_api_metrics WHERE blob2 = 'x'";
    const guarded = guardAeSql(sql);
    expect(guarded?.kind).toBe('select');
    if (guarded === null) return;
    expect(guarded.normalizedSql).toBe(sql);
    expect(guarded.previewSql).toBe('SELECT blob1 FROM o11y_api_metrics WHERE blob2 = ?');
    expect(applyAeLimit(guarded, 100)).toContain(TIMESTAMP_PREDICATE);
  });
});

describe('Analytics Engine result cache', () => {
  const okOutput = (size = 4) => ({
    status: 'ok' as const,
    httpStatus: 200,
    retryAfterSeconds: undefined,
    encodedBody: new Uint8Array(size),
    durationMs: 1,
  });

  it('stores exact-size encoded bodies instead of views pinning a larger upstream buffer', () => {
    const cache = new AnalyticsEngineResultCache();
    const backing = new Uint8Array(1024);
    const output = { ...okOutput(4), encodedBody: backing.subarray(0, 4) };
    cache.set('key', output, 100, 0);
    const cached = cache.get('key', 10);
    expect(cached).toBeDefined();
    expect(cached?.encodedBody).not.toBe(output.encodedBody);
    expect(cached?.encodedBody.buffer.byteLength).toBe(4);
    expect(cached?.encodedBody.byteLength).toBe(4);
  });

  it('bounds entries and bytes with LRU eviction and expiry pruning', () => {
    const cache = new AnalyticsEngineResultCache({ maxEntries: 2, maxBytes: 8 });
    const first = okOutput(4);
    const second = okOutput(4);
    const third = okOutput(4);
    cache.set('a', first, 100, 0);
    cache.set('b', second, 100, 0);
    expect(cache.get('a', 10)).toBe(first);
    cache.set('c', third, 100, 20);
    expect(cache.get('b', 20)).toBeUndefined();
    expect(cache.get('a', 20)).toBe(first);
    expect(cache.get('c', 20)).toBe(third);
    expect(cache.get('a', 200)).toBeUndefined();
    cache.set('large', okOutput(9), 100, 20);
    expect(cache.get('large', 20)).toBeUndefined();
  });

  it('enforces distinct select and catalog TTL tiers', () => {
    const cache = new AnalyticsEngineResultCache();
    const output = okOutput();
    cache.set('select', output, AE_RESULT_CACHE_TTL_MS, 0);
    cache.set('catalog', output, AE_CATALOG_CACHE_TTL_MS, 0);
    expect(cache.get('select', AE_RESULT_CACHE_TTL_MS)).toBeUndefined();
    expect(cache.get('catalog', AE_RESULT_CACHE_TTL_MS)).toBe(output);
    expect(cache.get('catalog', AE_CATALOG_CACHE_TTL_MS)).toBeUndefined();
  });

  it('coalesces identical flights and caches only ok outputs', async () => {
    const cache = new AnalyticsEngineResultCache();
    const output = okOutput();
    let release!: (value: typeof output) => void;
    const run = vi.fn(
      () =>
        new Promise<typeof output>(resolve => {
          release = resolve;
        })
    );
    const options = { ttlMs: 1_000, deadlineMs: Date.now() + 1_000, startedAt: Date.now() };
    const first = cache.executeFlight('key', options, run);
    const second = cache.executeFlight('key', options, run);
    await Promise.resolve();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    release(output);
    expect(await Promise.all([first, second])).toEqual([output, output]);
    expect(cache.get('key')).toBe(output);

    const failure = {
      status: 'unavailable' as const,
      httpStatus: 503,
      retryAfterSeconds: 10,
      encodedBody: new Uint8Array(4),
    };
    await cache.executeFlight('fail', options, async () => failure);
    expect(cache.get('fail')).toBeUndefined();
  });

  it('isolates waiter timeouts and aborts only when the last waiter leaves', async () => {
    vi.useFakeTimers();
    try {
      const cache = new AnalyticsEngineResultCache();
      const output = okOutput();
      let signal: AbortSignal | undefined;
      let release!: (value: typeof output) => void;
      const run = vi.fn((flightSignal: AbortSignal) => {
        signal = flightSignal;
        return new Promise<typeof output>(resolve => {
          release = resolve;
        });
      });
      const now = Date.now();
      const shortWaiter = cache.executeFlight(
        'key',
        { ttlMs: 1_000, deadlineMs: now + 1_000, startedAt: now },
        run
      );
      const longWaiter = cache.executeFlight(
        'key',
        { ttlMs: 1_000, deadlineMs: now + 5_000, startedAt: now },
        run
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await shortWaiter).status).toBe('timeout');
      expect(signal?.aborted).toBe(false);
      release(output);
      expect((await longWaiter).status).toBe('ok');
      expect(signal?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps a shared flight lifetime relative to its start across joiners', async () => {
    vi.useFakeTimers();
    try {
      const cache = new AnalyticsEngineResultCache();
      let signal: AbortSignal | undefined;
      const run = vi.fn((flightSignal: AbortSignal) => {
        signal = flightSignal;
        return new Promise<ReturnType<typeof okOutput>>(() => {});
      });
      const startedAt = Date.now();
      const first = cache.executeFlight(
        'key',
        { ttlMs: 1_000, deadlineMs: startedAt + 1_000, startedAt },
        run
      );
      await vi.advanceTimersByTimeAsync(500);
      const second = cache.executeFlight(
        'key',
        { ttlMs: 1_000, deadlineMs: startedAt + 50_000, startedAt },
        run
      );
      await vi.advanceTimersByTimeAsync(29_000);
      const third = cache.executeFlight(
        'key',
        { ttlMs: 1_000, deadlineMs: startedAt + 80_000, startedAt },
        run
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(signal?.aborted).toBe(true);
      expect((await first).status).toBe('timeout');
      expect((await second).status).toBe('timeout');
      expect((await third).status).toBe('timeout');
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts the upstream flight when its last waiter times out', async () => {
    vi.useFakeTimers();
    try {
      const cache = new AnalyticsEngineResultCache();
      let signal: AbortSignal | undefined;
      const run = vi.fn((flightSignal: AbortSignal) => {
        signal = flightSignal;
        return new Promise<ReturnType<typeof okOutput>>(() => {});
      });
      const now = Date.now();
      const pending = cache.executeFlight(
        'key',
        { ttlMs: 1_000, deadlineMs: now + 1_000, startedAt: now },
        run
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await pending).status).toBe('timeout');
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prevents invalidated in-flight responses from repopulating the cache', async () => {
    const cache = new AnalyticsEngineResultCache();
    const output = okOutput();
    let release!: (value: typeof output) => void;
    const run = () =>
      new Promise<typeof output>(resolve => {
        release = resolve;
      });
    const pending = cache.executeFlight(
      'key',
      { ttlMs: 1_000, deadlineMs: Date.now() + 1_000, startedAt: Date.now() },
      run
    );
    await Promise.resolve();
    await Promise.resolve();
    cache.invalidate();
    release(output);
    expect((await pending).status).toBe('ok');
    expect(cache.get('key')).toBeUndefined();
  });

  it('drops an invalidated key flight without invalidating unrelated flights', async () => {
    const cache = new AnalyticsEngineResultCache();
    const oldOutput = okOutput(4);
    const freshOutput = okOutput(8);
    const unrelatedOutput = okOutput(12);
    let releaseOld!: (value: typeof oldOutput) => void;
    let releaseUnrelated!: (value: typeof unrelatedOutput) => void;
    const oldRun = vi.fn(
      () =>
        new Promise<typeof oldOutput>(resolve => {
          releaseOld = resolve;
        })
    );
    const unrelatedRun = vi.fn(
      () =>
        new Promise<typeof unrelatedOutput>(resolve => {
          releaseUnrelated = resolve;
        })
    );
    const options = { ttlMs: 1_000, deadlineMs: Date.now() + 1_000, startedAt: Date.now() };
    const oldPending = cache.executeFlight('key', options, oldRun);
    const unrelatedPending = cache.executeFlight('other', options, unrelatedRun);
    await Promise.resolve();
    await Promise.resolve();
    cache.invalidate('key');
    const freshRun = vi.fn(async () => freshOutput);
    const freshPending = cache.executeFlight('key', options, freshRun);
    await Promise.resolve();
    await Promise.resolve();
    expect(freshRun).toHaveBeenCalledTimes(1);
    releaseUnrelated(unrelatedOutput);
    expect((await unrelatedPending).status).toBe('ok');
    expect(cache.get('other')).toBe(unrelatedOutput);
    releaseOld(oldOutput);
    expect((await oldPending).status).toBe('ok');
    expect((await freshPending).status).toBe('ok');
    expect(cache.get('key')).toBe(freshOutput);
  });

  it('caps concurrent flights and rejects overflow work without overwriting cached entries', async () => {
    const cache = new AnalyticsEngineResultCache({ maxFlights: 1 });
    const output = okOutput();
    let release!: (value: typeof output) => void;
    const run = vi.fn(
      () =>
        new Promise<typeof output>(resolve => {
          release = resolve;
        })
    );
    const options = { ttlMs: 1_000, deadlineMs: Date.now() + 1_000, startedAt: Date.now() };
    const tracked = cache.executeFlight('key', options, run);
    await Promise.resolve();
    await Promise.resolve();
    const identical = cache.executeFlight('key', options, run);
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    const overflowRun = vi.fn(async () => okOutput(8));
    const overflow = await cache.executeFlight('overflow', options, overflowRun);
    expect(overflowRun).not.toHaveBeenCalled();
    expect(overflow.status).toBe('unavailable');
    expect(overflow.httpStatus).toBe(503);
    release(output);
    expect(await tracked).toBe(output);
    expect(await identical).toBe(output);
    expect(cache.get('key')).toBe(output);
    expect(cache.get('overflow')).toBeUndefined();
  });
});

describe('Analytics Engine SQL guard alias analysis', () => {
  const word = (text: string): Token => ({ kind: 'word', text });
  const symbol = (text: string): Token => ({ kind: 'punctuation', text });

  it('tracks sensitive taint through repeated and nested AS aliases', () => {
    const chained = guardAeSql('SELECT password AS a1 AS a2 AS a3 FROM o11y_api_metrics');
    expect(chained?.kind).toBe('select');
    expect(chained?.sensitiveNames).toEqual(new Set(['a1', 'a2', 'a3']));

    const nested = guardAeSql(
      'SELECT (((password AS a1) AS a2) AS a3) AS a4 FROM o11y_api_metrics'
    );
    expect(nested?.kind).toBe('select');
    expect(nested?.sensitiveNames).toEqual(new Set(['a1', 'a2', 'a3', 'a4']));
  });

  it('preserves taint across multi-element tuples containing aliases', () => {
    const sensitive = guardAeSql(
      'SELECT (blob1 AS a1, password AS a2) AS a3 FROM o11y_api_metrics'
    );
    expect(sensitive?.kind).toBe('select');
    expect(sensitive?.sensitiveNames).toEqual(new Set(['a2', 'a3']));

    const clean = guardAeSql('SELECT (blob1 AS a1, blob2 AS a2) AS a3 FROM o11y_api_metrics');
    expect(clean?.kind).toBe('select');
    expect(clean?.sensitiveNames).toEqual(new Set());
  });

  it('does not mark outputs whose SQL expressions use subscripts', () => {
    for (const sql of [
      "SELECT splitByChar(',', blob1)[-1] AS last_value FROM o11y_api_metrics",
      'SELECT arr[1:2] AS slice_value FROM o11y_api_metrics',
      'SELECT arr[i + 1] AS next_value FROM o11y_api_metrics',
      "SELECT ['password'] AS literal_value FROM o11y_api_metrics",
      "SELECT DISTINCT ['password'] AS literal_value FROM o11y_api_metrics",
      "SELECT ALL ['password'] AS literal_value FROM o11y_api_metrics",
      "SELECT c FROM (SELECT DISTINCT ['password'] AS c FROM o11y_api_metrics)",
      "SELECT c FROM (SELECT ALL ['password'] AS c FROM o11y_api_metrics)",
      "SELECT CASE WHEN blob1 = 'x' THEN ['password'] ELSE ['password'] END AS literal_value FROM o11y_api_metrics",
      "SELECT * FROM (SELECT ['password'] AS c FROM o11y_api_metrics)",
      "SELECT c FROM (SELECT * FROM (SELECT ['password'] AS c FROM o11y_api_metrics))",
      "SELECT blob1 * ['password'] AS c FROM o11y_api_metrics",
    ]) {
      const guarded = guardAeSql(sql);
      expect(guarded?.kind).toBe('select');
      expect(guarded?.sensitiveNames).toEqual(new Set());
    }
    for (const sql of [
      "SELECT splitByChar(',', password)[-1] AS last_password FROM o11y_api_metrics",
      'SELECT `arr`[`k`] AS bracketed_key FROM o11y_api_metrics',
      'SELECT arr[password] AS bracketed_value FROM o11y_api_metrics',
      "SELECT properties[toString('password')] AS computed_key FROM o11y_api_metrics",
      "SELECT column_ifexists(`k`, '') AS conditional_key FROM o11y_api_metrics",
      "SELECT CASE WHEN blob1 = 'x' THEN properties ELSE properties END['password'] AS c FROM o11y_api_metrics",
      "SELECT first['password'] AS c FROM o11y_api_metrics",
      "SELECT left['password'] AS c FROM o11y_api_metrics",
      "SELECT window['password'] AS c FROM o11y_api_metrics",
      "SELECT t.offset['password'] AS c FROM o11y_api_metrics AS t",
      "SELECT t.limit['password'] AS c FROM o11y_api_metrics AS t",
      "SELECT t.by['password'] AS c FROM o11y_api_metrics AS t",
      "SELECT t.where['password'] AS c FROM o11y_api_metrics AS t",
      "SELECT t.select['password'] AS c FROM o11y_api_metrics AS t",
      "SELECT by['password'] AS c FROM o11y_api_metrics",
      "SELECT ALL by['password'] AS c FROM o11y_api_metrics",
      "SELECT DISTINCT by['password'] AS c FROM o11y_api_metrics",
      "SELECT DISTINCT ON (blob1) by['password'] AS c FROM o11y_api_metrics",
      "SELECT where['password'] AS c FROM o11y_api_metrics",
      "SELECT NOT by['password'] AS c FROM o11y_api_metrics",
      "SELECT c FROM (SELECT where['password'] AS c FROM o11y_api_metrics)",
      "SELECT c FROM (SELECT by['password'] AS c FROM o11y_api_metrics)",
      "SELECT (SELECT by['password']) AS c FROM o11y_api_metrics",
      "SELECT func(select['password']) AS c FROM o11y_api_metrics",
      "SELECT * FROM (SELECT where['password'] AS c FROM o11y_api_metrics)",
      "SELECT c FROM (SELECT * FROM (SELECT where['password'] AS c FROM o11y_api_metrics))",
      "SELECT blob1, select['password'] AS c FROM o11y_api_metrics",
      "SELECT 1 + select['password'] AS c FROM o11y_api_metrics",
      'SELECT password + select AS c FROM o11y_api_metrics',
      "SELECT CASE WHEN blob1 = 'x' THEN then['password'] ELSE '' END AS c FROM o11y_api_metrics",
      "SELECT CASE WHEN blob1 = 'x' THEN when['password'] ELSE '' END AS c FROM o11y_api_metrics",
      "SELECT CASE WHEN blob1 = 'x' THEN else['password'] ELSE '' END AS c FROM o11y_api_metrics",
      "SELECT CASE WHEN blob1 = 'x' THEN end['password'] ELSE '' END AS c FROM o11y_api_metrics",
    ]) {
      const sensitive = guardAeSql(sql);
      expect(sensitive?.kind).toBe('select');
      expect(sensitive?.sensitiveNames.size).toBeGreaterThan(0);
    }
  });

  it('preserves unnamed, chained AS, and table-alias handling', () => {
    expect(guardAeSql('SELECT password AS 1 FROM o11y_api_metrics')).toBeNull();
    expect(guardAeSql('SELECT blob1 AS 1 FROM o11y_api_metrics')?.kind).toBe('select');

    const asAlias = guardAeSql('SELECT password AS AS x FROM o11y_api_metrics');
    expect(asAlias?.kind).toBe('select');
    expect(asAlias?.sensitiveNames).toEqual(new Set(['AS', 'x']));

    const tableAlias = guardAeSql('SELECT blob1 FROM o11y_api_metrics AS password');
    expect(tableAlias?.kind).toBe('select');
    expect(tableAlias?.sensitiveNames).toEqual(new Set());

    const implicit = guardAeSql('SELECT password secret FROM o11y_api_metrics');
    expect(implicit?.kind).toBe('select');
    expect(implicit?.sensitiveNames).toEqual(new Set(['secret']));
  });

  it('tracks sensitive taint through CAST type expressions', () => {
    for (const type of [
      'String',
      "'String'",
      'Nullable(String)',
      'FixedString(8)',
      'Decimal(10, 2)',
      'LowCardinality(String)',
      'DateTime64(3)',
    ]) {
      const guarded = guardAeSql(
        `SELECT CAST(password AS ${type}) AS safe_name FROM o11y_api_metrics`
      );
      expect(guarded?.kind).toBe('select');
      expect(guarded?.sensitiveNames.has('safe_name')).toBe(true);
      expect(guarded?.sensitiveNames.has('String')).toBe(false);
      expect(guarded?.sensitiveNames.has('Nullable')).toBe(false);
    }
  });

  it('keeps outer aliases tainted for nested, implicit, and parenthesized CAST forms', () => {
    const nested = guardAeSql(
      'SELECT CAST(CAST(password AS String) AS Nullable(String)) AS safe_name FROM o11y_api_metrics'
    );
    expect(nested?.kind).toBe('select');
    expect(nested?.sensitiveNames.has('safe_name')).toBe(true);

    const implicit = guardAeSql(
      'SELECT CAST(password AS Nullable(String)) alias FROM o11y_api_metrics'
    );
    expect(implicit?.kind).toBe('select');
    expect(implicit?.sensitiveNames.has('alias')).toBe(true);

    const parenthesized = guardAeSql(
      'SELECT CAST((password AS p) AS Nullable(String)) AS alias FROM o11y_api_metrics'
    );
    expect(parenthesized?.kind).toBe('select');
    expect(parenthesized?.sensitiveNames.has('p')).toBe(true);
    expect(parenthesized?.sensitiveNames.has('alias')).toBe(true);
  });

  it('keeps non-sensitive and qualified CAST behavior unchanged', () => {
    const clean = guardAeSql(
      'SELECT CAST(blob1 AS Nullable(String)) AS safe FROM o11y_api_metrics'
    );
    expect(clean?.kind).toBe('select');
    expect(clean?.sensitiveNames).toEqual(new Set());

    const counted = guardAeSql(
      'SELECT CAST(count(password) AS Nullable(String)) AS c FROM o11y_api_metrics'
    );
    expect(counted?.kind).toBe('select');
    expect(counted?.sensitiveNames.has('c')).toBe(false);

    const qualified = guardAeSql('SELECT x.cast(password AS y) AS safe_name FROM o11y_api_metrics');
    expect(qualified?.kind).toBe('select');
  });

  it('does not emit CAST type names as derived columns', () => {
    const tokens: Token[] = [
      word('SELECT'),
      word('CAST'),
      symbol('('),
      word('password'),
      word('AS'),
      word('Nullable'),
      symbol('('),
      word('String'),
      symbol(')'),
      symbol(')'),
      word('AS'),
      word('safe_name'),
      word('FROM'),
      word('o11y_api_metrics'),
    ];
    const columns = derivedColumns(tokens);
    const names = columns.flatMap(column => column.names);
    expect(names).toContain('safe_name');
    expect(names).not.toContain('Nullable');
    expect(names).not.toContain('String');
  });

  it('keeps derived alias token work linear across repeated AS clauses', () => {
    const count = 1_000;
    const tokens: Token[] = [word('SELECT'), word('password')];
    for (let i = 0; i < count; i += 1) tokens.push(word('AS'), word(`a${i}`));
    const columns = derivedColumns(tokens);
    const expressionTokens = columns.reduce((total, column) => total + column.expression.length, 0);
    expect(columns.some(column => column.names.includes(`a${count - 1}`))).toBe(true);
    expect(expressionTokens).toBeLessThanOrEqual(tokens.length * 2);
  });

  it('keeps derived CAST alias token work linear across deep nesting', () => {
    const count = 500;
    const tokens: Token[] = [word('SELECT')];
    for (let i = 0; i < count; i += 1) tokens.push(word('CAST'), symbol('('));
    tokens.push(word('password'));
    for (let i = 0; i < count; i += 1) {
      tokens.push(
        word('AS'),
        word('Nullable'),
        symbol('('),
        word('String'),
        symbol(')'),
        symbol(')')
      );
    }
    tokens.push(word('AS'), word('safe_name'), word('FROM'), word('o11y_api_metrics'));
    const columns = derivedColumns(tokens);
    const expressionTokens = columns.reduce((total, column) => total + column.expression.length, 0);
    expect(columns.some(column => column.names.includes('safe_name'))).toBe(true);
    expect(expressionTokens).toBeLessThanOrEqual(tokens.length * 2);
  });

  it('keeps derived alias token work linear across deeply nested parenthesized AS clauses', () => {
    const count = 500;
    const tokens: Token[] = [word('SELECT')];
    for (let i = 0; i < count; i += 1) tokens.push(symbol('('));
    tokens.push(word('password'), word('AS'), word('a0'));
    for (let i = 1; i < count; i += 1) {
      tokens.push(symbol(')'), word('AS'), word(`a${i}`));
    }
    tokens.push(symbol(')'));
    const columns = derivedColumns(tokens);
    const expressionTokens = columns.reduce((total, column) => total + column.expression.length, 0);
    expect(columns.some(column => column.names.includes(`a${count - 1}`))).toBe(true);
    expect(expressionTokens).toBeLessThanOrEqual(tokens.length);
  });
});
