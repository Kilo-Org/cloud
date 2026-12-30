import {
  InternalReadProxyPprofResultSchema,
  InternalReadProxyTraceWaterfallResultSchema,
  INTERNAL_READ_PROXY_PATHS as PATHS,
  PERF_PROFILE_MAX_PROFILES,
  STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ,
  type BundleResult,
} from '@kilocode/sts-contracts';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthDeps } from '../../src/auth';
import { CF_ACCOUNT_ID, readConfig, tokenLedgerStub, type Env } from '../../src/env';
import { handleRequest } from '../../src/index';
import {
  invalidateSentryProjectIdCache,
  readSentryResponse,
  SentryProjectIdCache,
} from '../../src/sentry/client';
import { MAX_RAW_STRING_CHARS, normalizeRepositoryFile } from '../../src/perf-profile/paths';
import { projectSentrySpans } from '../../src/perf-profile/traces';
import { redactSensitive } from '../../src/upstream';
import { queryAuditEvents } from './audit-events';
import { fakeAuthDeps } from './fake-auth';

const CONFIG = readConfig(env);
const PPROF_TOKEN_NAME = 'IRP_CF_PPROF_READ_TOKEN';
const PPROF_TOKEN = ['cf', 'synthetic', 'only'].join('-');
const SENTRY_TOKEN_NAME = 'IRP_SENTRY_READ_TOKEN';
const SENTRY_TOKEN = ['sntryu', 'synthetic-only'].join('_');
const SYNTHETIC_SYMBOL = ['leak', ['xaat', 'synthetic'].join('-')].join(' ');
const SYNTHETIC_TOKEN_FRAGMENT = ['xaat', 'synthetic'].join('-');
const STS_BEARER = 'sts-workload-jwt-token';
const REQUEST_BODY = {
  repo: 'Kilo-Org/cloud',
  surfaceId: 'perf-profile-cloud',
  window: '7d',
  timeoutMs: 25_000,
} as const;
const ENCODER = new TextEncoder();

let JTI = crypto.randomUUID();

type StsOverrides = {
  workload?: string;
  jti?: string;
  expOffsetSeconds?: number;
};

function stsVerifier(overrides: StsOverrides = {}) {
  const workload = overrides.workload ?? 'kwf-scanner';
  const verify = vi.fn(async (_input: string, route: { scope: string }) => {
    const now = Math.floor(Date.now() / 1000);
    return {
      ok: true as const,
      issuerKind: 'sts',
      credential: 'access_token',
      caller: { kind: 'service' as const, workload },
      claims: {
        iss: 'http://localhost:8825',
        aud: 'internal-read-proxy',
        sub: `service:${workload}`,
        client_id: workload,
        jti: overrides.jti ?? JTI,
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
  } as unknown as AuthDeps['verifier'];
}

async function setup(
  fetchUpstream: typeof fetch,
  verifier: AuthDeps['verifier'],
  secrets: Readonly<Record<string, string>> = {
    [PPROF_TOKEN_NAME]: PPROF_TOKEN,
    [SENTRY_TOKEN_NAME]: SENTRY_TOKEN,
  }
) {
  JTI = crypto.randomUUID();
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
  const testEnv: Env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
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
        { authDeps: () => authDeps, fetch: fetchUpstream }
      );
      const text = await response.text();
      await waitOnExecutionContext(ctx);
      return { status: response.status, text, body: JSON.parse(text) as unknown };
    },
  };
}

function varint(value: number | bigint): Uint8Array {
  const bytes: number[] = [];
  let remaining = BigInt(value);
  while (remaining >= 0x80n) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return new Uint8Array(bytes);
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

function fieldVarint(fieldNumber: number, value: number | bigint): Uint8Array {
  return concatBytes(varint((fieldNumber << 3) | 0), varint(value));
}

function fieldBytes(fieldNumber: number, payload: Uint8Array): Uint8Array {
  return concatBytes(varint((fieldNumber << 3) | 2), varint(payload.byteLength), payload);
}

function pprofProfile(kind: 'cpu' | 'heap', symbol: string, file: string): Uint8Array {
  const strings = [
    '',
    kind === 'cpu' ? 'cpu' : 'alloc_space',
    kind === 'cpu' ? 'nanoseconds' : 'bytes',
    symbol,
    file,
  ];
  const sampleType = concatBytes(fieldVarint(1, 1), fieldVarint(2, 2));
  const sample = concatBytes(fieldVarint(1, 1), fieldVarint(2, 8_000_000));
  const line = concatBytes(fieldVarint(1, 1), fieldVarint(2, 42));
  const location = concatBytes(fieldVarint(1, 1), fieldBytes(4, line));
  const fn = concatBytes(fieldVarint(1, 1), fieldVarint(2, 3), fieldVarint(4, 4));
  return concatBytes(
    fieldBytes(1, sampleType),
    fieldBytes(2, sample),
    fieldBytes(4, location),
    fieldBytes(5, fn),
    ...strings.map(value => fieldBytes(6, ENCODER.encode(value))),
    fieldVarint(9, 1_766_188_800_000_000_000n)
  );
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const source = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(copy);
      controller.close();
    },
  });
  return new Uint8Array(
    await new Response(source.pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
  );
}

function workerOf(input: RequestInfo | URL): string {
  const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
  return decodeURIComponent(url.pathname.split('/workers/workers/')[1]?.split('/')[0] ?? '');
}

function emptyPprofProfile(kind: 'cpu' | 'heap'): Uint8Array {
  const stringTable = [
    '',
    kind === 'cpu' ? 'cpu' : 'alloc_space',
    kind === 'cpu' ? 'nanoseconds' : 'bytes',
  ];
  const sampleType = concatBytes(fieldVarint(1, 1), fieldVarint(2, 2));
  return concatBytes(
    fieldBytes(1, sampleType),
    ...stringTable.map(str => fieldBytes(6, ENCODER.encode(str)))
  );
}

function sentrySpansPayload(project: string): unknown {
  if (project === 'kilocode-web') {
    return {
      data: [
        {
          trace: 'trace-1',
          id: 'span-a',
          parent_span: 'parent-0',
          'transaction.span_id': 'parent-0',
          'span.description': `db.query ${SENTRY_TOKEN} a@b.co`,
          'span.op': 'db.sql',
          'span.duration': 20,
          project: 'kilocode-web',
          'code.filepath': 'apps/example/src/a@b.co/route.ts',
          'code.lineno': 42,
        },
        {
          trace: 'trace-1',
          id: 'span-b',
          'transaction.span_id': 'parent-0',
          'span.description': 'db.query',
          'span.duration': 30,
          project: 'kilocode-web',
        },
      ],
    };
  }
  return {
    data: [
      {
        trace: 'trace-1',
        id: 'span-c',
        parent_span: 'span-a',
        'transaction.span_id': 'parent-0',
        'span.description': 'llm.call',
        'span.duration': 100,
        project: 'kilo-cloud-agent',
        'code.filepath': 'services/cloud-agent/src/handler.ts',
        'code.lineno': 7,
      },
      {
        trace: 'trace-2',
        id: 'span-evil',
        'span.description': 'must be dropped',
        'span.duration': 999,
        project: 'unprojected-project',
      },
    ],
  };
}

function deferred<T>() {
  let reject!: (reason?: unknown) => void;
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function projectLookupFetch(
  projects: readonly { id: string; slug: string }[],
  onCall?: () => void
): typeof fetch {
  return vi.fn<typeof fetch>(async input => {
    onCall?.();
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    );
    const prefix = '/api/0/projects/anaconda-nq/';
    expect(url.pathname.startsWith(prefix)).toBe(true);
    const slug = decodeURIComponent(url.pathname.slice(prefix.length, -1));
    const project = projects.find(candidate => candidate.slug === slug);
    return project === undefined ? new Response(null, { status: 404 }) : Response.json(project);
  });
}

function sentryProjectCacheArgs(args: {
  allowed?: readonly string[];
  cacheNegative?: boolean;
  deadlineMs?: number;
  fetchImpl: typeof fetch;
  outerSignal?: AbortSignal;
}) {
  return {
    allowedProjects: new Set(args.allowed ?? ['a']),
    cacheNegative: args.cacheNegative,
    deadlineMs: args.deadlineMs ?? Date.now() + 10_000,
    fetchImpl: args.fetchImpl,
    outerSignal: args.outerSignal ?? new AbortController().signal,
    token: 'synthetic-token',
  };
}

describe('perf-profile IRP routes for kwf-scanner', () => {
  beforeEach(() => {
    invalidateSentryProjectIdCache();
  });

  it('captures bounded CPU/heap pprof flamegraphs from allowlisted Workers with redaction and audit', async () => {
    const fetched: {
      body: { duration_ms: number; profile_type: 'cpu' | 'heap' };
      token: string | null;
      url: string;
    }[] = [];
    const fetchImpl = async function (
      this: unknown,
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> {
      expect(this).toBeUndefined();
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(init?.body as string) as {
        duration_ms: number;
        profile_type: 'cpu' | 'heap';
      };
      fetched.push({ body, token: headers.get('Authorization'), url });
      const file = 'apps/example/src/a@b.co/route.ts';
      const gzipped = await gzip(pprofProfile(body.profile_type, SYNTHETIC_SYMBOL, file));
      return new Response(gzipped, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    };
    const fetchUpstream = vi.fn<typeof fetch>(fetchImpl as unknown as typeof fetch);
    const verifier = stsVerifier();
    const proxy = await setup(fetchUpstream, verifier);
    const result = await proxy.post(PATHS.cloudflarePprof, REQUEST_BODY);
    expect(result.status).toBe(200);
    const parsed = InternalReadProxyPprofResultSchema.parse(result.body);
    expect(parsed.status).toBe('ok');
    if (parsed.status !== 'ok') throw new Error('expected ok');
    expect(parsed.profiles).toHaveLength(PERF_PROFILE_MAX_PROFILES);
    expect(parsed.rowCount).toBe(PERF_PROFILE_MAX_PROFILES);
    expect(fetchUpstream).toHaveBeenCalledTimes(PERF_PROFILE_MAX_PROFILES);
    expect(fetched.every(call => call.token === `Bearer ${PPROF_TOKEN}`)).toBe(true);
    expect(
      fetched.every(call => {
        const url = new URL(call.url);
        return (
          url.origin === 'https://api.cloudflare.com' &&
          url.pathname ===
            `/client/v4/accounts/${CF_ACCOUNT_ID}/workers/workers/${encodeURIComponent(
              workerOf(call.url)
            )}/versions/latest-deployed/profile`
        );
      })
    ).toBe(true);
    expect(fetched.every(call => call.body.duration_ms === 1_000)).toBe(true);
    expect(new Set(fetched.map(call => workerOf(call.url)))).toEqual(
      new Set([
        'cloud-agent-next',
        'event-service',
        'internal-read-proxy',
        'notifications',
        'o11y',
        'session-ingest',
        'session-sync',
        'sts',
        'usage-ingest',
        'uts',
      ])
    );
    expect(parsed.profiles.every(profile => profile.frames[0]?.symbol === 'leak [secret]')).toBe(
      true
    );
    expect(
      parsed.profiles.every(
        profile => profile.frames[0]?.file === 'apps/example/src/[email]/route.ts'
      )
    ).toBe(true);
    expect(result.text).not.toContain(SENTRY_TOKEN);
    expect(result.text).not.toContain(SYNTHETIC_TOKEN_FRAGMENT);
    expect(result.text).not.toContain('a@b.co');
    expect(verifier.verify).toHaveBeenCalledWith(
      `Bearer ${STS_BEARER}`,
      { issuer: 'sts', scope: STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ.scope },
      expect.anything()
    );
    const events = await queryAuditEvents(env, CONFIG, 'perf-profile', JTI);
    expect(events.map(event => event.type)).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
    for (const event of events) {
      expect(event.data.actor).toEqual({ kind: 'workload', id: 'kwf-scanner' });
      expect(event.data.attributes).toMatchObject({
        service: 'perf-profile',
        operation: 'cloudflare.pprof',
        target: 'cloudflare-pprof',
      });
    }
    expect(events[0]?.data.attributes.requestPreview).toBe(
      'cloudflare.pprof repo=Kilo-Org/cloud surface=perf-profile-cloud window=7d'
    );
  });

  it('projects Sentry span rows into one merged redacted trace waterfall and audits traces.waterfall', async () => {
    const urls: URL[] = [];
    const fetchImpl = async function (
      this: unknown,
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> {
      expect(this).toBeUndefined();
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      urls.push(url);
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${SENTRY_TOKEN}`);
      if (url.pathname.startsWith('/api/0/projects/anaconda-nq/')) {
        expect(url.searchParams.get('dataset')).toBeNull();
        const slug = url.pathname.split('/').at(-2);
        return Response.json(
          slug === 'kilocode-web'
            ? { id: '5', slug: 'kilocode-web' }
            : { id: '6', slug: 'kilo-cloud-agent' }
        );
      }
      expect(url.pathname).toBe('/api/0/organizations/anaconda-nq/events/');
      expect(url.searchParams.get('dataset')).toBe('spans');
      const rawProject = url.searchParams.get('project') ?? '';
      expect(rawProject).toMatch(/^\d+$/);
      expect(['5', '6']).toContain(rawProject);
      const fields = url.searchParams.getAll('field');
      expect(fields).toContain('id');
      expect(fields).toContain('span.description');
      expect(fields).toContain('span.op');
      expect(fields).toContain('span.duration');
      expect(fields).toContain('project');
      expect(fields).not.toContain('duration');
      const project = rawProject === '5' ? 'kilocode-web' : 'kilo-cloud-agent';
      return Response.json(sentrySpansPayload(project));
    };
    const fetchUpstream = vi.fn<typeof fetch>(fetchImpl as unknown as typeof fetch);
    const verifier = stsVerifier();
    const proxy = await setup(fetchUpstream, verifier);
    const result = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(result.status).toBe(200);
    const parsed = InternalReadProxyTraceWaterfallResultSchema.parse(result.body);
    expect(parsed.status).toBe('ok');
    if (parsed.status !== 'ok') throw new Error('expected ok');
    expect(urls).toHaveLength(4);
    expect(urls.slice(0, 2).map(url => url.pathname)).toEqual([
      '/api/0/projects/anaconda-nq/kilo-cloud-agent/',
      '/api/0/projects/anaconda-nq/kilocode-web/',
    ]);
    const spanUrls = urls.slice(2);
    expect(spanUrls).toHaveLength(2);
    for (const url of spanUrls) {
      expect(url.pathname).toBe('/api/0/organizations/anaconda-nq/events/');
      expect(url.searchParams.get('dataset')).toBe('spans');
      expect(url.searchParams.get('per_page')).toBe('100');
      expect(url.searchParams.getAll('field')).toContain('id');
    }
    expect(parsed.traces).toHaveLength(1);
    const trace = parsed.traces[0];
    expect(trace?.traceId).toBe('trace-1');
    expect(trace?.spans.map(span => span.name)).toEqual([
      'llm.call',
      'db.query',
      'db.query [secret] [email]',
    ]);
    const first = trace?.spans.find(span => span.spanId === 'span-a');
    const second = trace?.spans.find(span => span.spanId === 'span-b');
    const grandchild = trace?.spans.find(span => span.spanId === 'span-c');
    expect(first?.name).toBe('db.query [secret] [email]');
    expect(first?.file).toBe('apps/example/src/[email]/route.ts');
    expect(first?.line).toBe(42);
    expect(first?.parentSpanId).toBe('parent-0');
    expect(second?.parentSpanId).toBeUndefined();
    expect(grandchild?.parentSpanId).toBe('span-a');
    expect(result.text).not.toContain(SENTRY_TOKEN);
    expect(result.text).not.toContain('a@b.co');
    expect(result.text).not.toContain('must be dropped');
    expect(verifier.verify).toHaveBeenCalledWith(
      `Bearer ${STS_BEARER}`,
      { issuer: 'sts', scope: STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ.scope },
      expect.anything()
    );
    const events = await queryAuditEvents(env, CONFIG, 'perf-profile', JTI);
    expect(events.map(event => event.type)).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
    expect(events[0]?.data.attributes).toMatchObject({
      service: 'perf-profile',
      operation: 'traces.waterfall',
      target: 'sentry-traces',
    });
    expect(events[0]?.data.attributes.requestPreview).toBe(
      'traces.waterfall repo=Kilo-Org/cloud surface=perf-profile-cloud window=7d'
    );
  });

  it('reads HTTP 200 trace upstream bodies from streams into a successful waterfall response', async () => {
    const traceId = '00000000-0000-4000-8000-000000000001';
    const spanId = '00000000-0000-4000-8000-000000000002';
    const streamResponse = (body: unknown) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(ENCODER.encode(JSON.stringify(body)));
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    const fetchUpstream = vi.fn<typeof fetch>(async input => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname.startsWith('/api/0/projects/anaconda-nq/')) {
        const slug = url.pathname.split('/').at(-2);
        return streamResponse({
          id: slug === 'kilocode-web' ? '101' : '102',
          slug,
        });
      }
      const project = url.searchParams.get('project');
      return streamResponse({
        data:
          project === '101'
            ? [
                {
                  trace: traceId,
                  id: spanId,
                  'span.description': 'http.server',
                  'span.duration': 25,
                  project: 'kilocode-web',
                },
              ]
            : [],
      });
    });
    const proxy = await setup(fetchUpstream, stsVerifier());
    const result = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(result.status).toBe(200);
    const parsed = InternalReadProxyTraceWaterfallResultSchema.parse(result.body);
    expect(parsed.status).toBe('ok');
    if (parsed.status !== 'ok') throw new Error('expected ok');
    expect(parsed.traces).toHaveLength(1);
    expect(parsed.traces[0]?.traceId).toBe(traceId);
    expect(parsed.traces[0]?.spans.map(span => span.spanId)).toEqual([spanId]);
  });

  it('caches Sentry project IDs across trace waterfalls and invalidates only for stale-mapping span failures', async () => {
    let projectCalls = 0;
    let failMode: '400' | '404' | '429' | '500' | 'malformed' | null = null;
    const fetchUpstream = vi.fn<typeof fetch>(async input => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname.startsWith('/api/0/projects/anaconda-nq/')) {
        projectCalls += 1;
        const slug = url.pathname.split('/').at(-2);
        return Response.json(
          slug === 'kilocode-web'
            ? { id: '5', slug: 'kilocode-web' }
            : { id: '6', slug: 'kilo-cloud-agent' }
        );
      }
      const projectId = url.searchParams.get('project');
      if (failMode === '500') return new Response(null, { status: 500 });
      if (failMode === '429') return new Response(null, { status: 429 });
      if (failMode === '404') return new Response(null, { status: 404 });
      if (failMode === '400') return new Response(null, { status: 400 });
      if (failMode === 'malformed') return new Response('{not-json', { status: 200 });
      const project = projectId === '5' ? 'kilocode-web' : 'kilo-cloud-agent';
      return Response.json(sentrySpansPayload(project));
    });
    const proxy = await setup(fetchUpstream, stsVerifier());

    const first = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(first.status).toBe(200);
    expect(projectCalls).toBe(2);

    const cached = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(cached.status).toBe(200);
    expect(projectCalls).toBe(2);

    for (const [mode, expectedStatus] of [
      ['500', 503],
      ['429', 503],
    ] as const) {
      failMode = mode;
      const failed = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
      expect(failed.status).toBe(expectedStatus);
      failMode = null;
      const recovered = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
      expect(recovered.status).toBe(200);
      expect(projectCalls).toBe(2);
    }

    failMode = '400';
    const rejected = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(rejected.status).toBe(400);
    failMode = null;
    const refetchedAfter400 = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(refetchedAfter400.status).toBe(200);
    expect(projectCalls).toBe(4);

    failMode = '404';
    const missing = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(missing.status).toBe(404);
    failMode = null;
    const refetched = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(refetched.status).toBe(200);
    expect(projectCalls).toBe(6);

    failMode = 'malformed';
    const malformed = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(malformed.status).toBe(503);
    failMode = null;
    const recoveredAfterParse = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(recoveredAfterParse.status).toBe(200);
    expect(projectCalls).toBe(8);
  });

  it('forwards Durable Object namespace_id and actor_id in the Cloudflare profile body', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchUpstream = vi.fn<typeof fetch>(async (_input, init) => {
      bodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
      return new Response(Uint8Array.of(1, 2, 3, 4));
    });
    const proxy = await setup(fetchUpstream, stsVerifier());
    const actorId = 'a'.repeat(64);
    const result = await proxy.post(PATHS.cloudflarePprof, {
      ...REQUEST_BODY,
      actorId,
      namespaceId: 'Namespace123',
    });
    expect(result.status).toBe(503);
    expect(bodies.length).toBeGreaterThan(0);
    expect(
      bodies.every(body => body.namespace_id === 'Namespace123' && body.actor_id === actorId)
    ).toBe(true);
  });

  it('skips incomplete Sentry span rows while returning valid spans', async () => {
    const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname.startsWith('/api/0/projects/anaconda-nq/')) {
        const slug = url.pathname.split('/').at(-2);
        return Response.json({ id: slug === 'kilocode-web' ? '5' : '6', slug });
      }
      return Response.json({
        data: [
          {
            trace: 'trace-1',
            span_id: 'span-good',
            description: 'valid.span',
            'span.duration': 12,
            'project.name': 'kilocode-web',
          },
          { trace: 'trace-1', description: 'missing.span_id', 'span.duration': 5 },
        ],
      });
    };
    const proxy = await setup(vi.fn<typeof fetch>(fetchImpl), stsVerifier());
    const result = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(result.status).toBe(200);
    const parsed = InternalReadProxyTraceWaterfallResultSchema.parse(result.body);
    expect(parsed.status).toBe('ok');
    if (parsed.status !== 'ok') throw new Error('expected ok');
    expect(parsed.traces).toHaveLength(1);
    expect(parsed.traces[0]?.spans.map(span => span.spanId)).toEqual(['span-good']);
  });

  it('treats a direct project lookup 404 as not_found without caching misses', async () => {
    let lookupCalls = 0;
    let missing = true;
    const fetchUpstream = vi.fn<typeof fetch>(async input => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname.startsWith('/api/0/projects/anaconda-nq/')) {
        lookupCalls += 1;
        expect(url.pathname).not.toBe('/api/0/organizations/anaconda-nq/projects/');
        const slug = url.pathname.split('/').at(-2);
        if (slug === 'kilo-cloud-agent' && missing) {
          return new Response(null, { status: 404 });
        }
        return Response.json({ id: slug === 'kilocode-web' ? '5' : '6', slug });
      }
      const project = url.searchParams.get('project') === '5' ? 'kilocode-web' : 'kilo-cloud-agent';
      return Response.json(sentrySpansPayload(project));
    });
    const proxy = await setup(fetchUpstream, stsVerifier());
    const first = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(first.status).toBe(404);
    expect(first.body).toEqual({ status: 'not_found' });
    expect(lookupCalls).toBe(2);

    missing = false;
    const retried = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(retried.status).toBe(200);
    expect(lookupCalls).toBe(3);
  });

  it('issues concurrent direct project lookups only for allowlisted slugs', async () => {
    let activeLookups = 0;
    let peakLookups = 0;
    let lookupCalls = 0;
    const lookupGate = deferred<void>();
    const fetchUpstream = vi.fn<typeof fetch>(async input => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname.startsWith('/api/0/projects/anaconda-nq/')) {
        lookupCalls += 1;
        activeLookups += 1;
        peakLookups = Math.max(peakLookups, activeLookups);
        try {
          await lookupGate.promise;
          const slug = url.pathname.split('/').at(-2);
          return Response.json({ id: slug === 'kilocode-web' ? '5' : '6', slug });
        } finally {
          activeLookups -= 1;
        }
      }
      expect(url.pathname).toBe('/api/0/organizations/anaconda-nq/events/');
      return Response.json(sentrySpansPayload('kilocode-web'));
    });
    const proxy = await setup(fetchUpstream, stsVerifier());
    const pending = proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    await vi.waitFor(() => expect(lookupCalls).toBe(2), { interval: 5, timeout: 2_000 });
    expect(peakLookups).toBe(2);
    lookupGate.resolve();
    const result = await pending;
    expect(result.status).toBe(200);
    expect(lookupCalls).toBe(2);
    const projectUrls = fetchUpstream.mock.calls.map(([input]) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      return url.pathname;
    });
    expect(projectUrls.filter(path => path.includes('/projects/'))).toEqual([
      '/api/0/projects/anaconda-nq/kilo-cloud-agent/',
      '/api/0/projects/anaconda-nq/kilocode-web/',
    ]);
    expect(projectUrls).not.toContain('/api/0/organizations/anaconda-nq/projects/');
  });

  it('fails closed and aborts sibling lookups when a direct project response mismatches its slug', async () => {
    let siblingAborted = false;
    const fetchUpstream = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      const slug = url.pathname.split('/').at(-2);
      if (slug === 'kilocode-web') {
        return Response.json({ id: '6', slug: 'kilo-cloud-agent' });
      }
      await new Promise<void>((resolve, reject) => {
        const signal = init?.signal;
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, 100);
        const onAbort = () => {
          clearTimeout(timer);
          siblingAborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      return Response.json({ id: '5', slug: 'kilocode-web' });
    });
    const proxy = await setup(fetchUpstream, stsVerifier());
    const result = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(result.status).toBe(503);
    expect(result.body).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
    expect(siblingAborted).toBe(true);
  });

  it.each([PATHS.cloudflarePprof, PATHS.tracesWaterfall])(
    'rejects staff service tokens on %s',
    async path => {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json({}));
      const verifier = stsVerifier();
      const proxy = await setup(fetchUpstream, verifier);
      const subject = `perf-profile-test-${crypto.randomUUID()}`;
      const minted = await tokenLedgerStub(env, CONFIG, 'perf-profile').mint({
        subject,
        service: 'perf-profile',
        name: 'Staff token',
        ttlDays: 7,
        permissionGeneration: 1,
      });
      if (minted.status !== 'minted') throw new Error(`expected minted, got ${minted.status}`);
      const result = await proxy.post(path, REQUEST_BODY, minted.token);
      expect(result.status).toBe(401);
      expect(result.body).toEqual({ status: 'unauthorized' });
      expect(fetchUpstream).not.toHaveBeenCalled();
      expect(verifier.verify).not.toHaveBeenCalled();
    }
  );

  it('refuses other workloads, missing bearers, and invalid bodies before upstream execution', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json({}));
    const wrongWorkload = await setup(fetchUpstream, stsVerifier({ workload: 'web' }));
    const refused = await wrongWorkload.post(PATHS.cloudflarePprof, REQUEST_BODY);
    expect(refused.status).toBe(401);
    expect(refused.body).toEqual({ status: 'unauthorized' });
    expect(fetchUpstream).not.toHaveBeenCalled();

    const verifier = stsVerifier();
    const proxy = await setup(fetchUpstream, verifier);
    const missing = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY, null);
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual({ status: 'unauthorized' });
    const invalid = await proxy.post(PATHS.cloudflarePprof, {
      ...REQUEST_BODY,
      extra: 'not-allowed',
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ status: 'invalid_request' });
    for (const badActor of [
      { ...REQUEST_BODY, namespaceId: 'Namespace123' },
      { ...REQUEST_BODY, actorId: 'a'.repeat(64) },
    ]) {
      const halfActor = await proxy.post(PATHS.cloudflarePprof, badActor);
      expect(halfActor.status).toBe(400);
      expect(halfActor.body).toMatchObject({ status: 'invalid_request' });
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect(verifier.verify).not.toHaveBeenCalled();
  });

  it('fails closed on missing credentials, malformed upstream payloads, upstream denial, and timeout', async () => {
    const pprofBytes = await gzip(pprofProfile('cpu', 'symbol', 'apps/example/src/route.ts'));
    const noPprof = await setup(
      vi.fn<typeof fetch>(async () => new Response(pprofBytes)),
      stsVerifier(),
      { [SENTRY_TOKEN_NAME]: SENTRY_TOKEN }
    );
    const notConfigured = await noPprof.post(PATHS.cloudflarePprof, REQUEST_BODY);
    expect(notConfigured.status).toBe(503);
    expect(notConfigured.body).toEqual({ status: 'not_configured' });

    const badPprof = await setup(
      vi.fn<typeof fetch>(async () => new Response(Uint8Array.of(1, 2, 3, 4))),
      stsVerifier()
    );
    const malformedPprof = await badPprof.post(PATHS.cloudflarePprof, REQUEST_BODY);
    expect(malformedPprof.status).toBe(503);
    expect(malformedPprof.body).toMatchObject({ status: 'unavailable' });

    const badSentry = await setup(
      vi.fn<typeof fetch>(async () => Response.json({ data: 'not-an-array' })),
      stsVerifier()
    );
    const malformedTrace = await badSentry.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(malformedTrace.status).toBe(503);
    expect(malformedTrace.body).toMatchObject({ status: 'unavailable' });

    const denied = await setup(
      vi.fn<typeof fetch>(async () => new Response(null, { status: 401 })),
      stsVerifier()
    );
    const deniedTrace = await denied.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(deniedTrace.status).toBe(400);
    expect(deniedTrace.body).toMatchObject({ status: 'query_error', code: 'upstream_denied' });

    const hangingFetch = vi.fn<typeof fetch>((_input, init) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      return promise;
    });
    const timedOut = await setup(hangingFetch, stsVerifier());
    const timeoutResult = await timedOut.post(PATHS.cloudflarePprof, {
      ...REQUEST_BODY,
      timeoutMs: 1_000,
    });
    expect(timeoutResult.status).toBe(408);
    expect(timeoutResult.body).toEqual({ status: 'timeout' });
  });

  it('enforces the 1-active-lease perf-profile single-flight cap with a 429 rate_limited refusal', async () => {
    const fetchStarted = Promise.withResolvers<void>();
    const releaseFetch = Promise.withResolvers<void>();
    const fetchUpstream = vi.fn<typeof fetch>(async input => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      fetchStarted.resolve();
      await releaseFetch.promise;
      if (url.pathname.startsWith('/api/0/projects/anaconda-nq/')) {
        const slug = url.pathname.split('/').at(-2);
        return Response.json({ id: slug === 'kilocode-web' ? '5' : '6', slug });
      }
      expect(url.searchParams.get('project')).toMatch(/^\d+$/);
      const project = url.searchParams.get('project') === '5' ? 'kilocode-web' : 'kilo-cloud-agent';
      return Response.json(sentrySpansPayload(project));
    });
    const proxy = await setup(fetchUpstream, stsVerifier());
    const first = proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    await fetchStarted.promise;
    const second = await proxy.post(PATHS.tracesWaterfall, REQUEST_BODY);
    expect(second.status).toBe(429);
    expect(second.body).toEqual({ status: 'rate_limited', retryAfterSeconds: 2 });
    releaseFetch.resolve();
    const firstResult = await first;
    expect(firstResult.status).toBe(200);
  });

  it('skips valid zero-sample pprof captures on quiet Workers and keeps populated flamegraphs', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async (input, init) => {
      const body = JSON.parse(init?.body as string) as { profile_type: 'cpu' | 'heap' };
      const worker = workerOf(input);
      if (worker === 'cloud-agent-next') {
        const raw = pprofProfile(
          body.profile_type,
          SYNTHETIC_SYMBOL,
          'services/cloud-agent-next/src/index.ts'
        );
        return new Response(new Uint8Array(raw), {
          status: 200,
          headers: { 'content-type': 'application/protobuf' },
        });
      }
      return new Response(new Uint8Array(emptyPprofProfile(body.profile_type)), {
        status: 200,
        headers: { 'content-type': 'application/protobuf' },
      });
    });
    const proxy = await setup(fetchUpstream, stsVerifier());
    const result = await proxy.post(PATHS.cloudflarePprof, REQUEST_BODY);
    expect(result.status).toBe(200);
    const parsed = InternalReadProxyPprofResultSchema.parse(result.body);
    expect(parsed.status).toBe('ok');
    if (parsed.status !== 'ok') throw new Error('expected ok');
    expect(parsed.profiles).toHaveLength(2);
    expect(parsed.profiles.map(p => `${p.service}:${p.kind}`)).toEqual([
      'cloud-agent-next:cpu',
      'cloud-agent-next:heap',
    ]);

    const allEmptyFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(init?.body as string) as { profile_type: 'cpu' | 'heap' };
      return new Response(new Uint8Array(emptyPprofProfile(body.profile_type)), {
        status: 200,
        headers: { 'content-type': 'application/protobuf' },
      });
    });
    const emptyProxy = await setup(allEmptyFetch, stsVerifier());
    const emptyResult = await emptyProxy.post(PATHS.cloudflarePprof, REQUEST_BODY);
    expect(emptyResult.status).toBe(503);
    expect(emptyResult.body).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });

    const missingBodyFetch = vi.fn<typeof fetch>(async (input, init) => {
      const body = JSON.parse(init?.body as string) as { profile_type: 'cpu' | 'heap' };
      const worker = workerOf(input);
      if (worker === 'cloud-agent-next') {
        const raw = pprofProfile(
          body.profile_type,
          SYNTHETIC_SYMBOL,
          'services/cloud-agent-next/src/index.ts'
        );
        return new Response(new Uint8Array(raw), {
          status: 200,
          headers: { 'content-type': 'application/protobuf' },
        });
      }
      return new Response(new Uint8Array(0), {
        status: 200,
        headers: { 'content-type': 'application/protobuf' },
      });
    });
    const missingBodyProxy = await setup(missingBodyFetch, stsVerifier());
    const missingBodyResult = await missingBodyProxy.post(PATHS.cloudflarePprof, REQUEST_BODY);
    expect(missingBodyResult.status).toBe(503);
    expect(missingBodyResult.body).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });

    const truncatedSampleTypeOnly = fieldBytes(
      1,
      concatBytes(fieldVarint(1, 1), fieldVarint(2, 2))
    );
    const truncatedFetch = vi.fn<typeof fetch>(async (input, init) => {
      const body = JSON.parse(init?.body as string) as { profile_type: 'cpu' | 'heap' };
      const worker = workerOf(input);
      if (worker === 'cloud-agent-next') {
        const raw = pprofProfile(
          body.profile_type,
          SYNTHETIC_SYMBOL,
          'services/cloud-agent-next/src/index.ts'
        );
        return new Response(new Uint8Array(raw), {
          status: 200,
          headers: { 'content-type': 'application/protobuf' },
        });
      }
      return new Response(new Uint8Array(truncatedSampleTypeOnly), {
        status: 200,
        headers: { 'content-type': 'application/protobuf' },
      });
    });
    const truncatedProxy = await setup(truncatedFetch, stsVerifier());
    const truncatedResult = await truncatedProxy.post(PATHS.cloudflarePprof, REQUEST_BODY);
    expect(truncatedResult.status).toBe(503);
    expect(truncatedResult.body).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
  });

  it('advances queued pprof captures past a stalled capture without exceeding concurrency five', async () => {
    let started = 0;
    let active = 0;
    let peakActive = 0;
    let releaseStall!: () => void;
    const stall = new Promise<void>(resolve => {
      releaseStall = resolve;
    });
    const fetchUpstream = vi.fn<typeof fetch>(async (input, init) => {
      const body = JSON.parse(init?.body as string) as { profile_type: 'cpu' | 'heap' };
      const call = (started += 1);
      active += 1;
      peakActive = Math.max(peakActive, active);
      try {
        if (call === 1) await stall;
        const gzipped = await gzip(
          pprofProfile(body.profile_type, SYNTHETIC_SYMBOL, 'services/example/src/index.ts')
        );
        return new Response(gzipped, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      } finally {
        active -= 1;
      }
    });
    const proxy = await setup(fetchUpstream, stsVerifier());
    const pending = proxy.post(PATHS.cloudflarePprof, REQUEST_BODY);
    try {
      await vi.waitFor(() => expect(started).toBeGreaterThanOrEqual(6), {
        interval: 5,
        timeout: 2_000,
      });
      expect(peakActive).toBe(5);
    } finally {
      releaseStall();
    }
    const result = await pending;
    expect(result.status).toBe(200);
    expect(started).toBe(PERF_PROFILE_MAX_PROFILES);
    expect(peakActive).toBe(5);
    const parsed = InternalReadProxyPprofResultSchema.parse(result.body);
    expect(parsed.status).toBe('ok');
    if (parsed.status !== 'ok') throw new Error('expected ok');
    expect(parsed.profiles).toHaveLength(PERF_PROFILE_MAX_PROFILES);
  });

  it('cancels sibling pprof captures and preserves the first fatal error', async () => {
    let started = 0;
    let siblingAborted = false;
    const fetchUpstream = vi.fn<typeof fetch>(async (_input, init) => {
      const call = (started += 1);
      if (call === 2) {
        return new Response(null, { status: 403 });
      }
      await new Promise<void>((resolve, reject) => {
        const signal = init?.signal;
        const onAbort = () => {
          clearTimeout(timer);
          siblingAborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, 100);
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      return new Response(null, { status: 500 });
    });
    const proxy = await setup(fetchUpstream, stsVerifier());
    const result = await proxy.post(PATHS.cloudflarePprof, REQUEST_BODY);
    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      status: 'query_error',
      code: 'upstream_denied',
      message: 'upstream refused the read credential',
    });
    expect(siblingAborted).toBe(true);
    expect(started).toBe(5);
  });
});

describe('SentryProjectIdCache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('caches entries until TTL expiry and supports slug and full invalidation', async () => {
    let now = Date.now();
    let calls = 0;
    const fetchImpl = projectLookupFetch([{ id: '5', slug: 'a' }], () => {
      calls += 1;
    });
    const cache = new SentryProjectIdCache({ maxEntries: 10, now: () => now, ttlMs: 100 });

    const first = await cache.resolve(sentryProjectCacheArgs({ fetchImpl }));
    expect(first.ok && first.idsBySlug.get('a')).toBe('5');
    expect(calls).toBe(1);

    const cached = await cache.resolve(sentryProjectCacheArgs({ fetchImpl }));
    expect(cached.ok && cached.idsBySlug.get('a')).toBe('5');
    expect(calls).toBe(1);

    now += 100;
    const expired = await cache.resolve(sentryProjectCacheArgs({ fetchImpl }));
    expect(expired.ok && expired.idsBySlug.get('a')).toBe('5');
    expect(calls).toBe(2);

    cache.invalidate('a');
    const slugInvalidated = await cache.resolve(sentryProjectCacheArgs({ fetchImpl }));
    expect(slugInvalidated.ok && slugInvalidated.idsBySlug.get('a')).toBe('5');
    expect(calls).toBe(3);

    cache.invalidate();
    const allInvalidated = await cache.resolve(sentryProjectCacheArgs({ fetchImpl }));
    expect(allInvalidated.ok && allInvalidated.idsBySlug.get('a')).toBe('5');
    expect(calls).toBe(4);
  });

  it('evicts the least recently used entry when bounded', async () => {
    let calls = 0;
    const projects = [
      { id: '1', slug: 'a' },
      { id: '2', slug: 'b' },
      { id: '3', slug: 'c' },
    ];
    const fetchImpl = projectLookupFetch(projects, () => {
      calls += 1;
    });
    const now = Date.now();
    const cache = new SentryProjectIdCache({
      maxEntries: 2,
      now: () => now,
      ttlMs: 60_000,
    });

    const deadlineMs = now + 10_000;
    await cache.resolve(sentryProjectCacheArgs({ allowed: ['a'], deadlineMs, fetchImpl }));
    await cache.resolve(sentryProjectCacheArgs({ allowed: ['b'], deadlineMs, fetchImpl }));
    expect(calls).toBe(2);

    const hit = await cache.resolve(
      sentryProjectCacheArgs({ allowed: ['a'], deadlineMs, fetchImpl })
    );
    expect(hit.ok && hit.idsBySlug.get('a')).toBe('1');
    expect(calls).toBe(2);

    await cache.resolve(sentryProjectCacheArgs({ allowed: ['c'], deadlineMs, fetchImpl }));
    expect(calls).toBe(3);

    const stillCached = await cache.resolve(
      sentryProjectCacheArgs({ allowed: ['a', 'c'], deadlineMs, fetchImpl })
    );
    expect(stillCached.ok && stillCached.idsBySlug.get('c')).toBe('3');
    expect(calls).toBe(3);

    await cache.resolve(sentryProjectCacheArgs({ allowed: ['b'], deadlineMs, fetchImpl }));
    expect(calls).toBe(4);
  });

  it('does not leak negative cache entries or flights across negative-caching policies', async () => {
    let present = false;
    let calls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      calls += 1;
      return present ? Response.json({ id: '5', slug: 'a' }) : new Response(null, { status: 404 });
    });
    const cache = new SentryProjectIdCache({ now: () => Date.now(), ttlMs: 60_000 });

    const negativeMiss = await cache.resolve(
      sentryProjectCacheArgs({ cacheNegative: true, fetchImpl })
    );
    expect(negativeMiss.ok && negativeMiss.idsBySlug.size).toBe(0);
    expect(calls).toBe(1);

    const cachedMiss = await cache.resolve(
      sentryProjectCacheArgs({ cacheNegative: true, fetchImpl })
    );
    expect(cachedMiss.ok && cachedMiss.idsBySlug.size).toBe(0);
    expect(calls).toBe(1);

    present = true;
    const nonNegative = await cache.resolve(
      sentryProjectCacheArgs({ cacheNegative: false, fetchImpl })
    );
    expect(nonNegative.ok && nonNegative.idsBySlug.get('a')).toBe('5');
    expect(calls).toBe(2);

    cache.invalidate();
    const pendingLookup = deferred<Response>();
    const sharedFetch = vi.fn<typeof fetch>(() => pendingLookup.promise);
    const positivePending = cache.resolve(
      sentryProjectCacheArgs({ cacheNegative: false, fetchImpl: sharedFetch })
    );
    const negativePending = cache.resolve(
      sentryProjectCacheArgs({ cacheNegative: true, fetchImpl: sharedFetch })
    );
    expect(sharedFetch).toHaveBeenCalledTimes(2);
    pendingLookup.resolve(new Response(null, { status: 404 }));
    const [positiveFlight, negativeFlight] = await Promise.all([positivePending, negativePending]);
    expect(positiveFlight.ok && positiveFlight.idsBySlug.size).toBe(0);
    expect(negativeFlight.ok && negativeFlight.idsBySlug.size).toBe(0);

    const cachedMissAfterFlights = await cache.resolve(
      sentryProjectCacheArgs({ cacheNegative: true, fetchImpl: sharedFetch })
    );
    expect(cachedMissAfterFlights.ok && cachedMissAfterFlights.idsBySlug.size).toBe(0);
    expect(sharedFetch).toHaveBeenCalledTimes(2);
  });

  it('does not let a concurrent negative 404 flight overwrite a newer positive entry', async () => {
    const positiveLookup = deferred<Response>();
    const negativeLookup = deferred<Response>();
    const positiveFetch = vi.fn<typeof fetch>(() => positiveLookup.promise);
    const negativeFetch = vi.fn<typeof fetch>(() => negativeLookup.promise);
    const cache = new SentryProjectIdCache({ now: () => Date.now(), ttlMs: 60_000 });

    const positivePending = cache.resolve(
      sentryProjectCacheArgs({ cacheNegative: false, fetchImpl: positiveFetch })
    );
    const negativePending = cache.resolve(
      sentryProjectCacheArgs({ cacheNegative: true, fetchImpl: negativeFetch })
    );
    expect(positiveFetch).toHaveBeenCalledTimes(1);
    expect(negativeFetch).toHaveBeenCalledTimes(1);

    positiveLookup.resolve(Response.json({ id: '5', slug: 'a' }));
    const positiveResult = await positivePending;
    expect(positiveResult.ok && positiveResult.idsBySlug.get('a')).toBe('5');

    negativeLookup.resolve(new Response(null, { status: 404 }));
    const negativeResult = await negativePending;
    expect(negativeResult.ok && negativeResult.idsBySlug.size).toBe(0);

    const retryFetch = vi.fn<typeof fetch>();
    const cached = await cache.resolve(sentryProjectCacheArgs({ fetchImpl: retryFetch }));
    expect(cached.ok && cached.idsBySlug.get('a')).toBe('5');
    expect(retryFetch).not.toHaveBeenCalled();
  });

  it('does not cache project lookup failures and allows a later retry', async () => {
    let calls = 0;
    const failing = vi.fn<typeof fetch>(async () => {
      calls += 1;
      return new Response(null, { status: 500 });
    });
    const succeeding = projectLookupFetch([{ id: '5', slug: 'a' }], () => {
      calls += 1;
    });
    const cache = new SentryProjectIdCache({ now: () => Date.now(), ttlMs: 60_000 });

    const failed = await cache.resolve(sentryProjectCacheArgs({ fetchImpl: failing }));
    expect(failed).toEqual({ error: { retryAfterSeconds: 10, status: 'unavailable' }, ok: false });
    expect(calls).toBe(1);

    const retried = await cache.resolve(sentryProjectCacheArgs({ fetchImpl: succeeding }));
    expect(retried.ok && retried.idsBySlug.get('a')).toBe('5');
    expect(calls).toBe(2);
  });

  it('coalesces concurrent misses and keeps the flight alive while a waiter remains', async () => {
    const lookup = deferred<Response>();
    let signalSeen: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<typeof fetch>((_input, init) => {
      signalSeen = init?.signal;
      return lookup.promise;
    });
    const cache = new SentryProjectIdCache();

    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = cache.resolve(
      sentryProjectCacheArgs({ fetchImpl, outerSignal: firstController.signal })
    );
    const second = cache.resolve(
      sentryProjectCacheArgs({ fetchImpl, outerSignal: secondController.signal })
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    firstController.abort();
    await expect(first).resolves.toEqual({ error: { status: 'timeout' }, ok: false });
    expect(signalSeen?.aborted).toBe(false);

    lookup.resolve(Response.json({ id: '5', slug: 'a' }));
    const result = await second;
    expect(result.ok && result.idsBySlug.get('a')).toBe('5');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('aborts the shared flight when the last waiter cancels', async () => {
    let signalSeen: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<typeof fetch>((_input, init) => {
      signalSeen = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      });
    });
    const cache = new SentryProjectIdCache();
    const controller = new AbortController();

    const pending = cache.resolve(
      sentryProjectCacheArgs({ fetchImpl, outerSignal: controller.signal })
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    controller.abort();
    await expect(pending).resolves.toEqual({ error: { status: 'timeout' }, ok: false });
    expect(signalSeen?.aborted).toBe(true);

    const retryFetch = projectLookupFetch([{ id: '5', slug: 'a' }]);
    const retried = await cache.resolve(sentryProjectCacheArgs({ fetchImpl: retryFetch }));
    expect(retried.ok && retried.idsBySlug.get('a')).toBe('5');
    expect(retryFetch).toHaveBeenCalledTimes(1);
  });

  it('does not repopulate the cache when invalidated during an in-flight lookup', async () => {
    const lookup = deferred<Response>();
    const fetchImpl = vi.fn<typeof fetch>(() => lookup.promise);
    const cache = new SentryProjectIdCache();

    const pending = cache.resolve(sentryProjectCacheArgs({ fetchImpl }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    cache.invalidate('a');

    lookup.resolve(Response.json({ id: '5', slug: 'a' }));
    await expect(pending).resolves.toMatchObject({ ok: true });

    const retryFetch = projectLookupFetch([{ id: '6', slug: 'a' }]);
    const retried = await cache.resolve(sentryProjectCacheArgs({ fetchImpl: retryFetch }));
    expect(retried.ok && retried.idsBySlug.get('a')).toBe('6');
    expect(retryFetch).toHaveBeenCalledTimes(1);
  });

  it('bounds a shared flight by the longest active waiter deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const lookup = deferred<Response>();
    let signalSeen: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<typeof fetch>((_input, init) => {
      signalSeen = init?.signal;
      return lookup.promise;
    });
    const cache = new SentryProjectIdCache();

    const short = cache.resolve(
      sentryProjectCacheArgs({
        deadlineMs: Date.now() + 1_000,
        fetchImpl,
        outerSignal: new AbortController().signal,
      })
    );
    const long = cache.resolve(
      sentryProjectCacheArgs({
        deadlineMs: Date.now() + 5_000,
        fetchImpl,
        outerSignal: new AbortController().signal,
      })
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(short).resolves.toEqual({ error: { status: 'timeout' }, ok: false });
    expect(signalSeen?.aborted).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    lookup.resolve(Response.json({ id: '5', slug: 'a' }));
    const result = await long;
    expect(result.ok && result.idsBySlug.get('a')).toBe('5');
  });

  it('enforces the shared flight deadline when no waiter extends it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let signalSeen: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<typeof fetch>((_input, init) => {
      signalSeen = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      });
    });
    const cache = new SentryProjectIdCache();

    const pending = cache.resolve(
      sentryProjectCacheArgs({
        deadlineMs: Date.now() + 1_000,
        fetchImpl,
        outerSignal: new AbortController().signal,
      })
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toEqual({ error: { status: 'timeout' }, ok: false });
    expect(signalSeen?.aborted).toBe(true);
  });

  it('re-evaluates a provider deadline instead of snapshotting it before the body streams', async () => {
    const encoder = new TextEncoder();
    let deadlineMs = Date.now() + 100;
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              setTimeout(() => {
                deadlineMs = Date.now() + 2_000;
                controller.enqueue(encoder.encode('{"id":"5"}'));
                controller.close();
              }, 250);
            },
          })
        )
    );
    const raw = await readSentryResponse(
      { fetchImpl, token: 'synthetic-token', url: new URL('https://example.test/') },
      1024,
      () => deadlineMs
    );
    expect(raw.ok).toBe(true);
    if (raw.ok) expect(new TextDecoder().decode(raw.bytes)).toBe('{"id":"5"}');
  });
});

describe('projectSentrySpans redaction memoization', () => {
  const allowed = new Set(['kilo']);

  function row(overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      trace: 'trace-1',
      span_id: 'span-1',
      duration: 10,
      project: 'kilo',
      description: 'operation',
      ...overrides,
    };
  }

  function trackedRedactor(replace: (value: string) => string = value => value) {
    const counts = new Map<string, number>();
    const redact = (value: string): string => {
      counts.set(value, (counts.get(value) ?? 0) + 1);
      return replace(value);
    };
    return { redact, counts };
  }

  it('redacts repeated span fields and path segments once per unique short string', () => {
    const { redact, counts } = trackedRedactor(value => value.replaceAll('secret', '[x]'));
    const payload = {
      data: [0, 1, 2].map(index =>
        row({
          trace: 'trace-secret',
          span_id: `span-secret-${index}`,
          duration: 3 - index,
          description: 'operation-secret',
          project: 'secret',
          parent_span: 'parent-secret',
          'code.filepath': 'apps/web/src/secret-file.ts',
        })
      ),
    };
    const result = projectSentrySpans([payload], new Set(['kilo', 'secret']), redact);
    expect(result).toEqual({
      traces: [
        {
          traceId: 'trace-[x]',
          spans: [
            {
              count: 1,
              name: 'operation-[x]',
              p95Ms: 3,
              service: '[x]',
              spanId: 'span-[x]-0',
              file: 'apps/web/src/[x]-file.ts',
              parentSpanId: 'parent-[x]',
            },
            {
              count: 1,
              name: 'operation-[x]',
              p95Ms: 2,
              service: '[x]',
              spanId: 'span-[x]-1',
              file: 'apps/web/src/[x]-file.ts',
              parentSpanId: 'parent-[x]',
            },
            {
              count: 1,
              name: 'operation-[x]',
              p95Ms: 1,
              service: '[x]',
              spanId: 'span-[x]-2',
              file: 'apps/web/src/[x]-file.ts',
              parentSpanId: 'parent-[x]',
            },
          ],
        },
      ],
    });
    for (const value of [
      'trace-secret',
      'operation-secret',
      'secret',
      'parent-secret',
      'apps',
      'web',
      'src',
      'secret-file.ts',
    ]) {
      expect(counts.get(value), value).toBe(1);
    }
  });

  it('bounds memo entries and isolates span ids from low-cardinality field memoization', () => {
    const { redact, counts } = trackedRedactor();
    const payloads = Array.from({ length: 5 }, (_unused, payloadIndex) => ({
      data: Array.from({ length: 500 }, (_row, rowIndex) =>
        row({
          trace: `trace-${payloadIndex}`,
          span_id: `span-${payloadIndex}-${rowIndex}`,
          description: 'operation',
        })
      ),
    }));
    payloads.push({
      data: [
        row({ trace: 'trace-late', span_id: 'span-0-0' }),
        row({ trace: 'trace-late', span_id: 'span-4-499' }),
      ],
    });
    payloads.push({
      data: [0, 1, 2].map(index => row({ trace: 'trace-after', span_id: `span-after-${index}` })),
    });
    const result = projectSentrySpans(payloads, allowed, redact);
    expect(result).not.toBeNull();
    expect(counts.get('span-0-0')).toBe(1);
    expect(counts.get('span-4-499')).toBe(2);
    expect(counts.get('trace-after')).toBe(1);
    expect(counts.get('operation')).toBe(1);
  });

  it('keeps high-cardinality parent span ids out of the field memo', () => {
    const { redact, counts } = trackedRedactor();
    const payloads = Array.from({ length: 6 }, (_unused, payloadIndex) => ({
      data: Array.from({ length: 450 }, (_row, rowIndex) =>
        row({
          trace: `trace-${payloadIndex}-${Math.floor(rowIndex / 50)}`,
          span_id: `span-${payloadIndex}-${rowIndex}`,
          parent_span: `parent-${payloadIndex}-${rowIndex}`,
          description: 'operation',
        })
      ),
    }));
    payloads.push({
      data: [
        row({ trace: 'trace-late', span_id: 'span-late-1', description: 'late-operation' }),
        row({ trace: 'trace-late', span_id: 'span-late-2', description: 'late-operation' }),
      ],
    });
    const result = projectSentrySpans(payloads, allowed, redact);
    expect(result).not.toBeNull();
    expect(counts.get('operation')).toBe(1);
    expect(counts.get('late-operation')).toBe(1);
  });

  it('shares the span id memo between span ids and matching parent span ids', () => {
    const { redact, counts } = trackedRedactor();
    const payload = {
      data: [
        row({ trace: 'trace-1', span_id: 'span-a' }),
        row({ trace: 'trace-1', span_id: 'span-b', parent_span: 'span-a' }),
      ],
    };
    const result = projectSentrySpans([payload], allowed, redact);
    expect(result).not.toBeNull();
    expect(counts.get('span-a')).toBe(1);
  });

  it('memoizes long field keys within the shared character budget', () => {
    const { redact, counts } = trackedRedactor();
    const longName = `op-${'x'.repeat(300)}`;
    const payload = {
      data: [0, 1, 2].map(index =>
        row({ trace: 'trace-1', span_id: `span-${index}`, description: longName })
      ),
    };
    const result = projectSentrySpans([payload], allowed, redact);
    expect(result).not.toBeNull();
    expect(counts.get(longName)).toBe(1);
  });

  it('does not retain memoized redactions across calls', () => {
    const first = trackedRedactor(() => 'first');
    const second = trackedRedactor(() => 'second');
    const payload = { data: [row({ trace: 'abc', span_id: 'abc', description: 'abc' })] };
    const firstResult = projectSentrySpans([payload], allowed, first.redact);
    const secondResult = projectSentrySpans([payload], allowed, second.redact);
    expect(firstResult?.traces[0]?.traceId).toBe('first');
    expect(secondResult?.traces[0]?.traceId).toBe('second');
    expect(first.counts.get('abc')).toBeGreaterThan(0);
    expect(second.counts.get('abc')).toBeGreaterThan(0);
  });

  it('normalizes URL and delimited repository paths before segment splitting', () => {
    const normalize = (raw: string) =>
      normalizeRepositoryFile(raw, redactSensitive, { maxChars: 256 });
    const slashUserinfo = ['acct', ':part', '/seg@example.test'].join('');
    expect(normalize(`https://${slashUserinfo}/route.ts`)).toBe(
      'https://[secret]@example.test/route.ts'
    );
    const delimitedUserinfo = ['acct', ':part', '?seg', '#word@example.test'].join('');
    expect(normalize(`https://${delimitedUserinfo}/route.ts`)).toBe(
      'https://[secret]@example.test/route.ts'
    );
    const dsn = ['https://', 'a1b2c3', '@o123.ingest.sentry.io', '/456'].join('');
    expect(normalize(dsn)).toBe('[secret]');
    const postgres = ['post', 'gres://', 'acct:part', '/seg@db.example.test:5432/app'].join('');
    expect(normalize(postgres)).toBe('[secret]');
    for (const input of [
      ['Author', 'ization', ': Bea', 'rer abc', '/def'].join(''),
      ['{"tok', 'en":"abc', '/def"}'].join(''),
      ['{"tok', 'en":"abc/apps/def"}'].join(''),
      ['Author', 'ization', ': Bea', 'rer /packages/abc'].join(''),
    ]) {
      const output = normalize(input);
      expect(output).not.toContain('/def');
      expect(output).not.toContain('/packages/abc');
    }
    for (const input of [
      ['pass', 'word=/super', '/value'].join(''),
      ['pass', 'word=/apps/super', '/value'].join(''),
    ]) {
      expect(normalize(input)).toBe('password=[secret]');
    }
  });

  it('preserves per-segment email normalization for ordinary repository paths', () => {
    const normalize = (raw: string) =>
      normalizeRepositoryFile(raw, redactSensitive, { maxChars: 256 });
    expect(normalize('apps/example/src/user@example.test/route.ts')).toBe(
      'apps/example/src/[email]/route.ts'
    );
    expect(normalize('apps/example/src/user@example.test/route.ts:12')).toBe(
      'apps/example/src/[email]/route.ts:12'
    );
    expect(normalize('file:///apps/example/src/user@example.test/route.ts')).toBe(
      'apps/example/src/[email]/route.ts'
    );
    expect(normalize('https://example.com/apps/user@example.test/route.ts')).toBe(
      'apps/[email]/route.ts'
    );
  });

  it('strips query strings and fragments from span file paths', () => {
    const payload = {
      data: [
        row({
          'code.filepath': 'apps/example/src/route.ts?view=compact#part',
        }),
      ],
    };
    const result = projectSentrySpans([payload], allowed, redactSensitive);
    expect(result?.traces[0]?.spans[0]?.file).toBe('apps/example/src/route.ts');
  });

  it('bounds raw span strings and drops oversized identifiers', () => {
    const oversizedIdPayload = {
      data: [row({ trace: 't'.repeat(MAX_RAW_STRING_CHARS + 1), span_id: 'span-1' })],
    };
    expect(projectSentrySpans([oversizedIdPayload], allowed, redactSensitive)).toBeNull();

    const oversizedSpanIdPayload = {
      data: [row({ trace: 'trace-1', span_id: 's'.repeat(MAX_RAW_STRING_CHARS + 1) })],
    };
    expect(projectSentrySpans([oversizedSpanIdPayload], allowed, redactSensitive)).toBeNull();

    const { redact, counts } = trackedRedactor(value => value);
    const oversizedName = `op-${'x'.repeat(MAX_RAW_STRING_CHARS)}`;
    const oversizedParent = `parent-${'p'.repeat(MAX_RAW_STRING_CHARS)}`;
    const oversizedFile = `apps/example/src/${'x'.repeat(MAX_RAW_STRING_CHARS)}`;
    const payload = {
      data: [
        row({
          description: oversizedName,
          parent_span: oversizedParent,
          'code.filepath': oversizedFile,
        }),
      ],
    };
    const result = projectSentrySpans([payload], allowed, redact);
    const span = result?.traces[0]?.spans[0];
    expect(span?.name).toBe('[truncated]');
    expect(span?.parentSpanId).toBeUndefined();
    expect(span?.file).toBe('[truncated]');
    expect(oversizedName.length).toBeGreaterThan(MAX_RAW_STRING_CHARS);
    expect(oversizedParent.length).toBeGreaterThan(MAX_RAW_STRING_CHARS);
    expect(oversizedFile.length).toBeGreaterThan(MAX_RAW_STRING_CHARS);
    expect(counts.has(oversizedName)).toBe(false);
    expect(counts.has(oversizedParent)).toBe(false);
    expect(counts.has(oversizedFile)).toBe(false);
    expect([...counts.keys()].every(value => value.length <= MAX_RAW_STRING_CHARS)).toBe(true);
  });
});
