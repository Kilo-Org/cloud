import {
  INTERNAL_READ_PROXY_PATHS,
  InternalReadProxyAxiomAplResultSchema,
  InternalReadProxyManageResultSchema,
  UTS_STAFF_AUTHORIZATION_HEADER,
  isInternalReadProxyAuditEvent,
} from '@kilocode/sts-contracts';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { readConfig, type Env } from '../../src/env';
import { handleRequest } from '../../src/index';
import { sha256Hex } from '../../src/token-ledger';
import type * as AplGuardModule from '../../src/axiom/apl-guard';
import type * as UpstreamModule from '../../src/upstream';
import { queryAuditEvents } from './audit-events';
import { fakeAuthDeps, withMintBinding } from './fake-auth';

const redactSensitiveSpy = vi.hoisted(() => vi.fn<(text: string) => void>());
const guardAplSpy = vi.hoisted(() => vi.fn());

vi.mock('../../src/upstream', async () => {
  const actual = await vi.importActual<typeof UpstreamModule>('../../src/upstream');
  return {
    ...actual,
    redactSensitive(text: string) {
      redactSensitiveSpy(text);
      return actual.redactSensitive(text);
    },
  };
});

vi.mock('../../src/axiom/apl-guard', async () => {
  const actual = await vi.importActual<typeof AplGuardModule>('../../src/axiom/apl-guard');
  return {
    ...actual,
    guardApl(apl: string, maxRows: number) {
      guardAplSpy(apl, maxRows);
      return actual.guardApl(apl, maxRows);
    },
  };
});

const APL_PATH = INTERNAL_READ_PROXY_PATHS.axiomApl;
const TEST_TOKEN = ['xaat', '-fixture'].join('');
const BODY = {
  apl: "['vercel'] | project message",
  startTime: '2025-01-01T00:00:00.000Z',
  endTime: '2025-01-01T01:00:00.000Z',
};

function binding(hasSecret: boolean): NonNullable<Env['STS']> {
  return {
    mintTokens: vi.fn(),
    async getBundle() {
      const secrets: Record<string, { value: string; version: number }> = {};
      if (hasSecret) secrets.IRP_AXIOM_QUERY_TOKEN = { value: TEST_TOKEN, version: 1 };
      return {
        status: 'ok',
        workload: 'internal-read-proxy-local',
        environment: 'development',
        stale: false,
        etag: '"0123456789abcdef"',
        fetchedAt: new Date().toISOString(),
        secrets,
        missing: hasSecret ? [] : ['IRP_AXIOM_QUERY_TOKEN'],
      };
    },
  };
}

async function postApl(body: unknown, fetchImpl: typeof fetch, hasSecret = true) {
  const subject = `axiom-${crypto.randomUUID()}`;
  const testEnv = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    STS: binding(hasSecret),
  };

  const authDeps = fakeAuthDeps({}, subject);
  const ctx = createExecutionContext();
  const mintResponse = await handleRequest(
    new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensMint}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer fixture-sts',
        [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fixture-uts',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ service: 'axiom', name: 'Axiom test', permissionGeneration: 1 }),
    }),
    testEnv,
    ctx,
    { authDeps: () => withMintBinding(authDeps, { service: 'axiom' }) }
  );
  const minted = InternalReadProxyManageResultSchema.parse(await mintResponse.json());
  if (minted.status !== 'minted') throw new Error(`expected minted, got ${minted.status}`);
  const response = await handleRequest(
    new Request(`https://internal-read-proxy.test${APL_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${minted.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
    testEnv,
    ctx,
    { authDeps: () => authDeps, fetch: fetchImpl }
  );
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  return {
    status: response.status,
    result: InternalReadProxyAxiomAplResultSchema.parse(JSON.parse(text)),
    bytes: new TextEncoder().encode(text).byteLength,
    tokenId: minted.summary.tokenId,
  };
}

describe('Axiom APL query route', () => {
  it('memoizes repeated long strings within a request with identical redaction', async () => {
    redactSensitiveSpy.mockClear();
    const longMessage = `contact user@example.com with token ${TEST_TOKEN} ${'payload '.repeat(40)}`;
    const expected = `contact [email] with token [secret] ${'payload '.repeat(40)}`;
    expect(longMessage.length).toBeGreaterThan(256);
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { isPartial: false },
        tables: [
          {
            sources: [{ name: 'vercel' }],
            fields: [{ name: 'message', type: 'string' }],
            columns: [Array.from({ length: 5 }, () => longMessage)],
          },
        ],
      })
    );
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(200);
    expect(result).toMatchObject({
      status: 'ok',
      rows: Array.from({ length: 5 }, () => [expected]),
    });
    expect(redactSensitiveSpy.mock.calls.filter(([text]) => text === longMessage)).toHaveLength(1);
  });

  it('bounds the request memo by entry count without dropping redaction', async () => {
    redactSensitiveSpy.mockClear();
    const overflow = 'overflow value';
    const fields = ['a', 'b', 'c'].map(name => ({ name, type: 'string' }));
    const columns = [0, 1, 2].map(columnIndex =>
      Array.from({ length: 1000 }, (_, rowIndex) => {
        const index = rowIndex * 3 + columnIndex;
        return index < 2048 ? `unique-${index}` : overflow;
      })
    );
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { isPartial: false },
        tables: [{ sources: [{ name: 'vercel' }], fields, columns }],
      })
    );
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(200);
    expect(result).toMatchObject({ status: 'ok', rowCount: 1000 });
    expect(redactSensitiveSpy.mock.calls.filter(([text]) => text === overflow)).toHaveLength(952);
  });

  it('bounds the request memo by total cached characters', async () => {
    redactSensitiveSpy.mockClear();
    const values = Array.from(
      { length: 290 },
      (_, index) => `unique-${index}-${'x'.repeat(1_200)}`
    );
    const first = values[0]!;
    const last = values.at(-1)!;
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { isPartial: false },
        tables: [
          {
            sources: [{ name: 'vercel' }],
            fields: [{ name: 'message', type: 'string' }],
            columns: [[...values, first, last]],
          },
        ],
      })
    );
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(200);
    expect(result).toMatchObject({ status: 'ok', rowCount: 292 });
    expect(redactSensitiveSpy.mock.calls.filter(([text]) => text === first)).toHaveLength(1);
    expect(redactSensitiveSpy.mock.calls.filter(([text]) => text === last)).toHaveLength(2);
  });

  it('redacts oversized single strings accurately without caching them', async () => {
    redactSensitiveSpy.mockClear();
    const oversized = `contact user@example.com ${'x'.repeat(600_000)}`;
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { isPartial: false },
        tables: [
          {
            sources: [{ name: 'vercel' }],
            fields: [{ name: 'message', type: 'string' }],
            columns: [[oversized, oversized]],
          },
        ],
      })
    );
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(200);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.[0]).toBe(`contact [email] ${'x'.repeat(600_000)}`);
    expect(result.rows[1]?.[0]).toBe(result.rows[0]?.[0]);
    expect(redactSensitiveSpy.mock.calls.filter(([text]) => text === oversized)).toHaveLength(2);
  });

  it('redacts top-level sensitive columns including numeric cells while preserving counts', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { isPartial: false },
        tables: [
          {
            sources: [{ name: 'vercel' }],
            fields: [
              { name: 'password', type: 'string' },
              { name: 'session_id', type: 'long' },
              { name: 'token_count', type: 'long' },
              { name: 'message', type: 'string' },
            ],
            columns: [['opaque-value'], [987654], [42], ['hello']],
          },
        ],
      })
    );
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(200);
    expect(result).toMatchObject({
      status: 'ok',
      rows: [['[secret]', '[secret]', 42, 'hello']],
    });
  });

  it.each([
    ['project c = password', 'c', true],
    ["extend c = tostring(['request.headers.authorization'])", 'c', true],
    ['project-rename c = session_id', 'c', true],
    ['extend b = password | project c = strcat(b, message)', 'c', true],
    ['summarize c = max(password) by id', 'c', true],
    ['summarize count() by c = session_id', 'c', true],
    ["union (['kilo-audit'] | project c = password)", 'c', true],
    ['parse password with * "=" c', 'c', true],
    ["extend ['x.y'] = password | summarize max(['x.y'])", 'max_x.y', true],
    ['extend a.b = password | project z = a.b', 'z', true],
    ["extend a.b = password | project z = ['a']['b']", 'z', true],
    ['extend a.b = password | project a', 'a', true],
    ['extend b = password | summarize max(b) | project c = max_b', 'c', true],
    ['extend b = password | summarize make_set(b)', 'make_set_b', true],
    ['extend b = password | summarize make_list(b) | project c = list_b[0]', 'c', true],
    ["extend ['x.y'] = password | summarize max(['x.y']) | project c = ['max_x.y']", 'c', true],
    ['serialize c = password | project c', 'c', true],
    ['extend b = password | extend p = pack_all() | project c = p', 'c', true],
    ["extend b = password | project c = ['\\u0062']", 'c', true],
    ["extend ['\\u0061'] = message | project c = id", 'c', false],
    ["project ['a\\.b'], c = id", 'c', false],
    ['extend b = password | summarize dcount(b) | project c = dcount_b', 'c', false],
    ['extend b = password | project c = blob, b', 'c', false],
    ['summarize c = count(pack_all())', 'c', false],
    ['extend c = message | where password == "x"', 'c', false],
    ['summarize c = dcount(session_id)', 'c', false],
    ['summarize c = sum(toint(inputTokens))', 'c', false],
    ['summarize arg_max(_time, id), count() by message', 'message', false],
    [
      "extend r = parse_json(tostring(message)) | extend k = 'password' | project c = r[k]",
      'c',
      true,
    ],
    ["extend r = parse_json(tostring(message)) | project c = r[tostring('password')]", 'c', true],
    [
      "extend r = parse_json(tostring(message)) | extend k = 'password' | project c = parse_json(r)[k]",
      'c',
      true,
    ],
    ["extend k = 'id' | project c = column_ifexists(k, 'message')", 'c', true],
    ["extend r = parse_json(tostring(message)) | project c = r['safe']", 'c', false],
    ["extend r = parse_json(tostring(message)) | project c = r['password']", 'c', true],
    ['extend r = parse_json(tostring(message)) | project c = r[0]', 'c', false],
    ['summarize c = dcount(session_id[k])', 'c', false],
    ["extend c = message | where session_id[k] == 'x'", 'c', false],
    [
      "extend r = parse_json(tostring(message)) | extend k = 'password' | project s = r[k] | extend p = pack_all() | project c = p",
      'c',
      true,
    ],
  ])('judges the output of %s by the column it derives from', async (stages, name, redacted) => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { isPartial: false },
        tables: [
          {
            sources: [{ name: 'vercel' }],
            fields: [{ name, type: 'string' }],
            columns: [['opaque']],
          },
        ],
      })
    );
    const { result } = await postApl({ ...BODY, apl: `['vercel'] | ${stages}` }, fetchImpl);
    expect(result).toMatchObject({ status: 'ok', rows: [[redacted ? '[secret]' : 'opaque']] });
  });

  it('redacts columns derived from pack_all and dynamic key extraction', async () => {
    const apl =
      "['vercel'] | extend p = pack_all() | extend k = bag_keys(p) | mv-expand k | extend c = p[tostring(k)] | project k, c";
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { isPartial: false },
        tables: [
          {
            sources: [{ name: 'vercel' }],
            fields: [
              { name: 'k', type: 'string' },
              { name: 'c', type: 'string' },
            ],
            columns: [['password'], ['opaque-secret-value']],
          },
        ],
      })
    );
    const { status, result } = await postApl({ ...BODY, apl }, fetchImpl);
    expect(status).toBe(200);
    expect(result).toMatchObject({
      status: 'ok',
      rows: [['[secret]', '[secret]']],
    });
  });

  it.each([
    'project tolower(password) | where isnotempty(Column1)',
    'project tolower(password) | project-rename c = Column1',
    'summarize count() by tolower(password)',
    'summarize arg_max(_time, session_id) by id',
    'extend b = password | project strcat(b, message)',
    'serialize tolower(password)',
    "extend ['\\u0061'] = password",
    "extend ['\\x61'] = password",
    "extend ['\\141'] = password",
    "extend ['a\\nb'] = password",
    "extend ['a\\.b'] = password",
    "extend [@'a''b'] = password",
    "project-rename x['\\u0061'] = password",
    "parse password with * '=' ['\\u0061']",
    "extend b = password | project ['\\u0062']",
    "extend b = password | summarize max(['\\u0062'])",
    'extend r = parse_json(tostring(message)) | project r[k]',
    "extend k = 'password' | project column_ifexists(k, '')",
    'project pack_all()',
    'summarize pack_all()',
    'project request[k]',
  ])('refuses %s, whose sensitive output has no explicit alias', async stages => {
    const fetchImpl = vi.fn<typeof fetch>();
    const { status, result } = await postApl({ ...BODY, apl: `['vercel'] | ${stages}` }, fetchImpl);
    expect(status).toBe(400);
    expect(result).toEqual({
      status: 'invalid_request',
      message: 'APL must give every expression over a sensitive field an explicit alias',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['kilo', 'irp', 'x'].join('_'),
    ['kilo', 'pat', 'x'].join('_'),
    ['kilo', 'bot', 'x'].join('_'),
    ['xaat', 'fixture'].join('-'),
    ['xapt', 'fixture'].join('-'),
    ['sntrys', 'fixture'].join('_'),
    ['sntryu', 'fixture'].join('_'),
    ['phx', 'fixture'].join('_'),
    ['postgres:', '//example.test'].join(''),
  ])('rejects credential prefix %s before dispatching upstream', async prefix => {
    const fetchImpl = vi.fn<typeof fetch>();
    const { status, result } = await postApl(
      { ...BODY, apl: `['vercel'] | where message == '${prefix}'` },
      fetchImpl
    );
    expect(status).toBe(400);
    expect(result).toMatchObject({ status: 'invalid_request' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects crafted unterminated block comments without rescanning', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}));
    const started = performance.now();
    const { result } = await postApl(
      { ...BODY, apl: `['vercel'] /*${' /*'.repeat(4_000)}` },
      fetchImpl
    );
    expect(performance.now() - started).toBeLessThan(5000);
    expect(result.status).not.toBe('ok');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('strips comments, queries allowed datasets, transposes and redacts cells, and audits the result', async () => {
    const apl = [
      '/* audit comment body */ vercel',
      "| union withsource=source (['cloudflare-logpush'] | project id, message), ['kilo-audit']",
      "| join kind=inner (['vercel'] | project id) on id",
      "| where message == @'externaldata | union * // text ''inside''' // comment",
      '| project id, message',
    ].join('\n');
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel', 'cloudflare-logpush'],
        status: { rowsMatched: 3, isPartial: true, isEstimate: true },
        tables: [
          {
            sources: [{ name: 'vercel' }, { name: 'cloudflare-logpush' }],
            fields: [
              { name: 'id', type: 'int' },
              { name: 'message', type: 'dynamic' },
            ],
            columns: [
              [1, 2, 3],
              [
                `seen ${TEST_TOKEN} from 203.0.113.1`,
                { context: ['2001:db8::1', ['sntryu', '_fixture'].join('')] },
                'extra row',
              ],
            ],
          },
        ],
      })
    );
    const { status, result, tokenId, bytes } = await postApl(
      { ...BODY, apl, maxRows: 2 },
      fetchImpl
    );
    expect(status).toBe(200);
    expect(result).toMatchObject({
      status: 'ok',
      columns: [
        { name: 'id', type: 'int' },
        { name: 'message', type: 'dynamic' },
      ],
      rows: [
        [1, 'seen [secret] from [ip]'],
        [2, { context: ['[ip]', '[secret]'] }],
      ],
      rowCount: 2,
      truncated: true,
      isPartial: true,
      isEstimate: true,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=tabular');
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${TEST_TOKEN}`,
        'content-type': 'application/json',
        'user-agent': 'kilo-internal-read-proxy/1.0',
      },
      signal: expect.any(AbortSignal),
    });
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const upstreamBody: unknown = JSON.parse(rawBody);
    expect(upstreamBody).toMatchObject({
      startTime: BODY.startTime,
      endTime: BODY.endTime,
      apl: expect.stringMatching(/\| take 3$/),
    });
    expect(rawBody).not.toContain('audit comment body');
    expect(rawBody).toContain('externaldata | union * // text');

    const events = await queryAuditEvents(env, readConfig(env), 'axiom', tokenId);
    expect(events.map(event => event.type)).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
    const metadata = {
      tokenId,
      service: 'axiom',
      operation: 'apl',
      target: 'vercel',
      requestSha256: await sha256Hex(apl),
      requestLength: apl.length,
      requestPreview: `datasets=[cloudflare-logpush,kilo-audit,vercel] ${BODY.startTime}..${BODY.endTime} vercel | union withsource=source ([?] | project id, message), [?] | join kind=inner ([?] | project id) on id | where message == ? | project id, message`,
    };
    for (const event of events) {
      expect(isInternalReadProxyAuditEvent(event)).toBe(true);
      expect(event.data.attributes).toMatchObject(metadata);
    }
    expect(events[1]?.data.attributes).toMatchObject({
      bytesOut: bytes,
      truncated: true,
      rowCount: 2,
    });
  });

  it('scrubs punycode and overlapping emails and preserves colliding email keys in cells', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { rowsMatched: 1, isPartial: false, isEstimate: false },
        tables: [
          {
            sources: [{ name: 'vercel' }],
            fields: [{ name: 'message', type: 'dynamic' }],
            columns: [
              [
                {
                  'a@example.com': 1,
                  'b@example.com': 2,
                  note: 'person@example.xn--p1ai user@host@example.com a@b@c@example.com',
                },
              ],
            ],
          },
        ],
      })
    );
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(200);
    expect(result).toMatchObject({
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

  it.each(['cloudflare-workers-uts', 'byok-encryption'] as const)(
    'allows newly enabled operational dataset %s',
    async dataset => {
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        Response.json({
          datasetNames: [dataset],
          status: { rowsMatched: 1, isPartial: false, isEstimate: false },
          tables: [
            {
              sources: [{ name: dataset }],
              fields: [{ name: 'count_', type: 'int' }],
              columns: [[1]],
            },
          ],
        })
      );
      const { status, result } = await postApl(
        { ...BODY, apl: `['${dataset}'] | summarize count()` },
        fetchImpl
      );
      expect(status).toBe(200);
      expect(result).toMatchObject({ status: 'ok', rowCount: 1, rows: [[1]] });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    "['vercel'] | extend parts = split(message, ',') | mv-expand parts to typeof(string) | summarize count() by parts",
    "['vercel'] | mv-expand message",
    "['vercel'] | union (['cloudflare-logpush'] | mv-expand Logs) | count",
  ])('allows mv-expand of one plain column (case %#)', async apl => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { rowsMatched: 1, isPartial: false, isEstimate: false },
        tables: [{ fields: [{ name: 'count_', type: 'integer' }], columns: [[1]] }],
      })
    );
    const { status, result } = await postApl({ ...BODY, apl }, fetchImpl);
    expect(status).toBe(200);
    expect(result).toMatchObject({ status: 'ok', rows: [[1]] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    "['vercel'] | join (externaldata(id:string)[]) on id",
    "['supabase-production'] | count",
    "['supabase-identity-store'] | count",
    "['vercel'] | union ['cloudflare-logpush'], ['supabase-production']",
    "['vercel'] | join kind=inner (['supabase-production'] | project id) on id",
    "['vercel'] | lookup ['supabase-production'] on id",
    "['vercel'] | lookup ['cloudflare-logpush'] on id",
    "['vercel'] | union (['kilo-audit'] | union ['supabase-production'])",
    "['*'] | count",
    "['vercel'] | union *",
    "['vercel'] | union withsource=source vercel*",
    "['vercel'] | where id in (['supabase-production'])",
    "['vercel'] | count; ['supabase-production'] | count",
    `['vercel'] | count // ${TEST_TOKEN}`,
    "['vercel'] | make-series count() on _time step 1h",
    "['vercel'] | mv-expand",
    "['vercel'] | mv-expand (['supabase-production'])",
    "['vercel'] | mv-expand ['supabase-production']",
    "['vercel'] | mv-expand 'message'",
    "['vercel'] | mv-expand message, id",
    "['vercel'] | mv-expand x = split(message, ',')",
    "['vercel'] | mv-expand split(message, ',')",
    "['vercel'] | mv-expand message to typeof(dynamic)",
    "['vercel'] | mv-expand message to typeof(string) limit 10",
    "['vercel'] | mv-expand message in (['supabase-production'])",
    "['vercel'] | extend value = mv-expand",
    "['vercel'] | extend value = toscalar(1)",
    "['vercel'] | extend value = abs(1-foo-toscalar(2))",
    "['vercel'] | extend value = abs(1-foo-make-series(2))",
    "['vercel'] | extend value = abs(1-foo-mv-expand(2))",
  ])('refuses disallowed query syntax before contacting Axiom (case %#)', async apl => {
    const fetchImpl = vi.fn<typeof fetch>();
    const { status, result } = await postApl({ ...BODY, apl }, fetchImpl);
    expect(status).toBe(400);
    expect(result.status).toBe('invalid_request');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['over seven days', BODY.startTime, '2025-01-08T00:00:00.001Z'],
    [
      'ending in the future',
      new Date().toISOString(),
      new Date(Date.now() + 3_600_000).toISOString(),
    ],
  ])('refuses a range %s', async (_label, startTime, endTime) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const { status, result } = await postApl({ ...BODY, startTime, endTime }, fetchImpl);
    expect(status).toBe(400);
    expect(result.status).toBe('invalid_request');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not mark an aggregation as truncated when source matches exceed maxRows', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { rowsMatched: 4, isPartial: false },
        tables: [{ fields: [{ name: 'count_', type: 'integer' }], columns: [[4]] }],
      })
    );
    const { result } = await postApl({ ...BODY, apl: "['vercel'] | count", maxRows: 2 }, fetchImpl);
    expect(result).toMatchObject({
      status: 'ok',
      rows: [[4]],
      rowCount: 1,
      truncated: false,
      isPartial: false,
      isEstimate: false,
    });
  });

  it('keeps the schema for a successful empty result with null column data', async () => {
    const columns = [{ name: 'message', type: 'string' }];
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        status: { rowsMatched: 0, isPartial: false },
        tables: [{ sources: [{ name: 'vercel' }], fields: columns, columns: null }],
      })
    );
    const { result } = await postApl(BODY, fetchImpl);
    expect(result).toMatchObject({
      status: 'ok',
      columns,
      rows: [],
      rowCount: 0,
      truncated: false,
    });
  });

  it.each(['datasetNames', 'first table', 'second table'])(
    'refuses a response reporting a non-allowlisted source in %s',
    async location => {
      const datasetNames = location === 'datasetNames' ? ['supabase-production'] : ['vercel'];
      const table = { fields: [{ name: 'message', type: 'string' }], columns: [['a']] };
      const disallowed = {
        ...table,
        sources: [{ name: 'vercel' }, { name: 'supabase-production' }],
      };
      const tables = location === 'first table' ? [disallowed] : [table];
      if (location === 'second table') tables.push(disallowed);
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        Response.json({ datasetNames, status: { isPartial: false }, tables })
      );
      const { status, result } = await postApl(BODY, fetchImpl);
      expect(status).toBe(503);
      expect(result.status).toBe('unavailable');
    }
  );

  it.each([
    ['missing', undefined, undefined],
    ['empty', [], []],
    ['not requested in datasetNames', ['vercel', 'kilo-audit'], [{ name: 'vercel' }]],
    ['not requested in table sources', ['vercel'], [{ name: 'cloudflare-logpush' }]],
  ])('refuses tabular responses with %s provenance', async (_label, datasetNames, sources) => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames,
        status: { isPartial: false },
        tables: [{ sources, fields: [{ name: 'message', type: 'string' }], columns: [['a']] }],
      })
    );
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(503);
    expect(result.status).toBe('unavailable');
  });

  it('refuses a response with provenance but no result table', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ datasetNames: ['vercel'], status: { isPartial: true }, tables: [] })
    );
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(503);
    expect(result.status).toBe('unavailable');
  });

  it.each([
    [200, 200],
    [200, 201],
    [201, 201],
  ])('validates %i fields against %i upstream columns', async (fieldCount, columnCount) => {
    const fields = Array.from({ length: fieldCount }, (_, i) => ({
      name: `field${i}`,
      type: 'integer',
    }));
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { isPartial: false },
        tables: [{ fields, columns: Array.from({ length: columnCount }, () => [1]) }],
      })
    );
    const { status, result } = await postApl(BODY, fetchImpl);
    if (columnCount === 200) {
      expect(status).toBe(200);
      expect(result).toMatchObject({ status: 'ok', columns: fields, rowCount: 1 });
    } else {
      expect(status).toBe(400);
      expect(result).toMatchObject({ status: 'query_error', code: 'TOO_MANY_COLUMNS' });
    }
  });

  it('preserves integer precision inside rows without stringifying safe numbers or floats', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          '{"datasetNames":["vercel"],"status":{"isPartial":false},"tables":[{"fields":[{"name":"data","type":"dynamic"}],"columns":[[[9007199254740993,-9223372036854775808,9007199254740993e0,1.25e400,9007199254740991,1.25]]]}]}'
        )
    );
    const { result } = await postApl(BODY, fetchImpl);
    expect(result).toMatchObject({
      status: 'ok',
      rows: [
        [
          [
            '9007199254740993',
            '-9223372036854775808',
            '9007199254740993e0',
            '1.25e400',
            9007199254740991,
            1.25,
          ],
        ],
      ],
    });
  });

  it('keeps finite floats numeric while preserving unsafe integers as strings', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          '{"datasetNames":["vercel"],"status":{"isPartial":false},"tables":[{"fields":[{"name":"data","type":"dynamic"}],"columns":[[[1.25,-0.5,1e-7,0.1,12345678901234567890,-12345678901234567890,9007199254740993.0,42]]]}]}'
        )
    );
    const { result } = await postApl(BODY, fetchImpl);
    expect(result).toMatchObject({
      status: 'ok',
      rows: [
        [
          [
            1.25,
            -0.5,
            1e-7,
            0.1,
            '12345678901234567890',
            '-12345678901234567890',
            '9007199254740993.0',
            42,
          ],
        ],
      ],
    });
  });

  it.each([
    [undefined, 123],
    ['50', 50],
    ['not a delay', 123],
    ['1.5', 123],
    ['Invalid Date', 123],
  ])('honors Axiom budget Retry-After headers (case %#)', async (retryAfter, retryAfterSeconds) => {
    const headers = new Headers({ 'x-querylimit-retry-after': '123' });
    if (retryAfter !== undefined) headers.set('retry-after', retryAfter);
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 429, headers }));
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(503);
    expect(result).toEqual({ status: 'unavailable', retryAfterSeconds });
  });

  it('refuses a malformed upstream table instead of returning misaligned rows', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { rowsMatched: 1, isPartial: false },
        tables: [{ fields: [{ name: 'message', type: 'string' }], columns: [['a'], ['b']] }],
      })
    );
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(503);
    expect(result.status).toBe('unavailable');
  });

  it('returns not_configured when the STS bundle lacks the Axiom token', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const { status, result } = await postApl(BODY, fetchImpl, false);
    expect(status).toBe(503);
    expect(result).toEqual({ status: 'not_configured' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('cancels the upstream stream when it crosses 2 MiB without Content-Length', async () => {
    const chunk = new Uint8Array(256 * 1024);
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) =>
      controller.enqueue(chunk)
    );
    const cancel = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(new ReadableStream({ pull, cancel }))
    );
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(502);
    expect(result).toEqual({ status: 'response_too_large' });
    expect(pull.mock.calls.length).toBeLessThan(11);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('cancels a slow body at the requested deadline even when fetch does not abort it', async () => {
    const cancel = vi.fn();
    const payload = new TextEncoder().encode(
      JSON.stringify({
        datasetNames: ['vercel'],
        status: { isPartial: false },
        tables: [{ fields: [{ name: 'message', type: 'string' }], columns: [['a']] }],
      })
    );
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      let finish: (() => void) | undefined;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            // Exercise the runtime body-read deadline independently of the fetch abort signal.
            const timer = setTimeout(() => {
              controller.enqueue(payload);
              controller.close();
            }, 1_500);
            finish = () => clearTimeout(timer);
          },
          cancel() {
            finish?.();
            cancel();
          },
        })
      );
    });
    const { status, result } = await postApl({ ...BODY, timeoutMs: 1_000 }, fetchImpl);
    expect(status).toBe(408);
    expect(result.status).toBe('timeout');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('refuses a result whose JSON exceeds 2 MiB after redaction', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        datasetNames: ['vercel'],
        status: { rowsMatched: 1, isPartial: false },
        tables: [
          {
            fields: [{ name: 'message', type: 'string' }],
            columns: [['Bearer a '.repeat(150_000)]],
          },
        ],
      })
    );
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(502);
    expect(result).toEqual({ status: 'response_too_large' });
  });

  it('selects primary non-_totals table with provenance and preserves floats vs integral numbers', async () => {
    const raw =
      '{"status":{"rowsMatched":2,"isPartial":false},"tables":[{"name":"_totals","sources":[{"name":"vercel"}],"fields":[{"name":"c","type":"int"}],"columns":[[99]]},{"name":"0","sources":[{"name":"vercel"}],"fields":[{"name":"small","type":"float"},{"name":"bigDot","type":"int"},{"name":"bigExp","type":"int"}],"columns":[[1e-7],[9007199254740993.0],[90071992547409930e-1]]}]}';
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(raw));
    const { status, result } = await postApl(BODY, fetchImpl);
    expect(status).toBe(200);
    expect(result).toMatchObject({
      status: 'ok',
      columns: [
        { name: 'small', type: 'float' },
        { name: 'bigDot', type: 'int' },
        { name: 'bigExp', type: 'int' },
      ],
      rows: [[1e-7, '9007199254740993.0', '90071992547409930e-1']],
      rowCount: 1,
    });
  });

  it('fails closed on _totals-only or multiple non-_totals tables', async () => {
    for (const tables of [
      [
        {
          name: '_totals',
          sources: [{ name: 'vercel' }],
          fields: [{ name: 'c', type: 'int' }],
          columns: [[1]],
        },
      ],
      [
        {
          name: '0',
          sources: [{ name: 'vercel' }],
          fields: [{ name: 'a', type: 'int' }],
          columns: [[1]],
        },
        {
          name: '1',
          sources: [{ name: 'vercel' }],
          fields: [{ name: 'b', type: 'int' }],
          columns: [[2]],
        },
      ],
    ]) {
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        Response.json({ status: { rowsMatched: 1, isPartial: false }, tables })
      );
      const { status, result } = await postApl(BODY, fetchImpl);
      expect(status).toBe(503);
      expect(result).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
    }
  });

  it('names the dataset refusal and lists the allowed datasets', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const { status, result } = await postApl(
      { ...BODY, apl: "['not-a-real-dataset'] | take 1" },
      fetchImpl
    );
    expect(status).toBe(400);
    if (result.status !== 'invalid_request') throw new Error('expected invalid_request');
    expect(result.message).toContain('dataset not allowed');
    expect(result.message).toContain('vercel');
    expect(result.message).toContain('kilo-audit');
    expect(result.message).not.toContain('not-a-real-dataset');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns the guard operator message for a refused operator', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const { status, result } = await postApl(
      { ...BODY, apl: "['vercel'] | make-series count() on _time step 1h" },
      fetchImpl
    );
    expect(status).toBe(400);
    if (result.status !== 'invalid_request') throw new Error('expected invalid_request');
    expect(result.message).toBe('APL contains an unsupported operator');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns the schema window message for a bad time range', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    for (const range of [
      { startTime: '2025-01-01T00:00:00.000Z', endTime: '2025-01-09T00:00:00.001Z' },
      { startTime: '2025-01-02T00:00:00.000Z', endTime: '2025-01-01T00:00:00.000Z' },
    ]) {
      const { status, result } = await postApl({ ...BODY, ...range }, fetchImpl);
      expect(status).toBe(400);
      if (result.status !== 'invalid_request') throw new Error('expected invalid_request');
      expect(result.message).toBe('endTime must be after startTime by at most 7 days');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('never echoes a query literal in the refusal message', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const literal = 'someone-private@example.com';
    for (const apl of [
      `['${literal}'] | take 1`,
      `['vercel'] | where message == '${literal}' | make-series count() on _time step 1h`,
      `['vercel'] | where message == '${literal}' and (`,
    ]) {
      const { status, result } = await postApl({ ...BODY, apl }, fetchImpl);
      expect(status).toBe(400);
      if (result.status !== 'invalid_request') throw new Error('expected invalid_request');
      expect(result.message).not.toContain(literal);
      expect(result.message).not.toContain('someone-private');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('uses the reviver-free JSON path for safe responses and keeps numeric precision fallbacks', async () => {
    const highPrecision = JSON.parse('0.12345678901234567') as number;
    const safeValue = {
      safeInt: 900719925474099,
      highPrecision,
      text: 'e E 12345678901234567890 "quoted" escaped \\ path',
      flags: [true, false, null],
    };
    const safeRaw = JSON.stringify({
      datasetNames: ['vercel'],
      status: { isPartial: false },
      tables: [
        {
          sources: [{ name: 'vercel' }],
          fields: [{ name: 'data', type: 'dynamic' }],
          columns: [[[safeValue]]],
        },
      ],
    });
    const unsafeRaw =
      '{"datasetNames":["vercel"],"status":{"isPartial":false},"tables":[{"sources":[{"name":"vercel"}],"fields":[{"name":"data","type":"dynamic"}],"columns":[[[9007199254740993,-9223372036854775808,9007199254740993e0,1.25e400,9007199254740991,1.25]]]}]}';
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const fetchSafe = vi.fn<typeof fetch>(async () => new Response(safeRaw));
      const { result: safeResult } = await postApl(BODY, fetchSafe);
      expect(safeResult).toMatchObject({
        status: 'ok',
        rows: [
          [
            [
              {
                ...safeValue,
                highPrecision,
                flags: [true, false, null],
              },
            ],
          ],
        ],
      });
      const safeParse = parseSpy.mock.calls.find(
        ([text]) => typeof text === 'string' && text.includes('"datasetNames"')
      );
      expect(safeParse?.[1]).toBeUndefined();

      parseSpy.mockClear();
      const fetchUnsafe = vi.fn<typeof fetch>(async () => new Response(unsafeRaw));
      const { result: unsafeResult } = await postApl(BODY, fetchUnsafe);
      expect(unsafeResult).toMatchObject({
        status: 'ok',
        rows: [
          [
            [
              '9007199254740993',
              '-9223372036854775808',
              '9007199254740993e0',
              '1.25e400',
              9007199254740991,
              1.25,
            ],
          ],
        ],
      });
      const unsafeParse = parseSpy.mock.calls.find(
        ([text]) => typeof text === 'string' && text.includes('"datasetNames"')
      );
      expect(unsafeParse?.[1]).toEqual(expect.any(Function));
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('returns timeout without redacting when the deadline expires by the time the response is read', async () => {
    redactSensitiveSpy.mockClear();
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const fetchImpl = vi.fn<typeof fetch>(async () => {
        offsetMs = 2_000;
        return new Response(null, { status: 200 });
      });
      const { status, result } = await postApl({ ...BODY, timeoutMs: 1_000 }, fetchImpl);
      expect(status).toBe(408);
      expect(result).toEqual({ status: 'timeout' });
      expect(redactSensitiveSpy).not.toHaveBeenCalled();
      const responseParse = parseSpy.mock.calls.find(
        ([text]) => typeof text === 'string' && text.includes('"datasetNames"')
      );
      expect(responseParse).toBeUndefined();
    } finally {
      parseSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('returns timeout without redacting when the deadline expires during the response read', async () => {
    redactSensitiveSpy.mockClear();
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const payload = new TextEncoder().encode(
        JSON.stringify({
          datasetNames: ['vercel'],
          status: { isPartial: false },
          tables: [
            {
              sources: [{ name: 'vercel' }],
              fields: [{ name: 'message', type: 'string' }],
              columns: [['contact user@example.com']],
            },
          ],
        })
      );
      const fetchImpl = vi.fn<typeof fetch>(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                offsetMs = 2_000;
                controller.enqueue(payload);
                controller.close();
              },
            })
          )
      );
      const { status, result } = await postApl({ ...BODY, timeoutMs: 1_000 }, fetchImpl);
      expect(status).toBe(408);
      expect(result).toEqual({ status: 'timeout' });
      expect(redactSensitiveSpy).not.toHaveBeenCalled();
      const responseParse = parseSpy.mock.calls.find(
        ([text]) => typeof text === 'string' && text.includes('"datasetNames"')
      );
      expect(responseParse).toBeUndefined();
    } finally {
      parseSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('stops materializing rows when the deadline expires between rows', async () => {
    redactSensitiveSpy.mockClear();
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
    try {
      redactSensitiveSpy.mockImplementationOnce(() => {
        offsetMs = 2_000;
      });
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        Response.json({
          datasetNames: ['vercel'],
          status: { isPartial: false },
          tables: [
            {
              sources: [{ name: 'vercel' }],
              fields: [{ name: 'message', type: 'string' }],
              columns: [['first-row-value', 'second-row-value']],
            },
          ],
        })
      );
      const { status, result } = await postApl({ ...BODY, timeoutMs: 1_000 }, fetchImpl);
      expect(status).toBe(408);
      expect(result).toEqual({ status: 'timeout' });
      expect(redactSensitiveSpy.mock.calls.some(([text]) => text === 'second-row-value')).toBe(
        false
      );
    } finally {
      redactSensitiveSpy.mockReset();
      nowSpy.mockRestore();
    }
  });

  it('skips column redaction when the deadline expires after the last row', async () => {
    redactSensitiveSpy.mockClear();
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
    try {
      redactSensitiveSpy.mockImplementationOnce(() => {
        offsetMs = 2_000;
      });
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        Response.json({
          datasetNames: ['vercel'],
          status: { isPartial: false },
          tables: [
            {
              sources: [{ name: 'vercel' }],
              fields: [{ name: 'uniquecolumnname', type: 'string' }],
              columns: [['only-row-value']],
            },
          ],
        })
      );
      const { status, result } = await postApl({ ...BODY, timeoutMs: 1_000 }, fetchImpl);
      expect(status).toBe(408);
      expect(result).toEqual({ status: 'timeout' });
      expect(redactSensitiveSpy.mock.calls.some(([text]) => text === 'uniquecolumnname')).toBe(
        false
      );
    } finally {
      redactSensitiveSpy.mockReset();
      nowSpy.mockRestore();
    }
  });

  it('runs guardApl once for rejected queries and returns the specific refusal message', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const literal = 'private-value-1234567890';
    const cases = [
      {
        apl: `['vercel'] | where message == '${literal}' | make-series count() on _time step 1h`,
        expected: 'APL contains an unsupported operator',
      },
      {
        apl: `['${literal}'] | take 1`,
        expected: `dataset not allowed; allowed datasets: cloudflare-logpush, vercel, kilo-audit, cloudflare-workers-uts, byok-encryption`,
      },
    ];
    for (const testCase of cases) {
      guardAplSpy.mockClear();
      const { status, result } = await postApl({ ...BODY, apl: testCase.apl }, fetchImpl);
      expect(status).toBe(400);
      if (result.status !== 'invalid_request') throw new Error('expected invalid_request');
      expect(result.message).toBe(testCase.expected);
      expect(result.message).not.toContain(literal);
      expect(guardAplSpy).toHaveBeenCalledTimes(1);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
