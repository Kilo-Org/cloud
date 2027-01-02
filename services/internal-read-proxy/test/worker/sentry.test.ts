import {
  INTERNAL_READ_PROXY_PATHS as PATHS,
  INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS,
  InternalReadProxySentryResultSchema,
  SentryEventProjectionSchema,
  SentryIssueProjectionSchema,
  SentryProjectProjectionSchema,
  SentryReleaseProjectionSchema,
  isInternalReadProxyAuditEvent,
  type BundleResult,
} from '@kilocode/sts-contracts';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { readConfig, tokenLedgerStub, type Env } from '../../src/env';
import { handleRequest } from '../../src/index';
import { readSentryResponse } from '../../src/sentry/client';
import { createSentryProjections, projectText } from '../../src/sentry/project';
import { sha256Hex } from '../../src/token-ledger';
import { queryAuditEvents } from './audit-events';
import { fakeAuthDeps } from './fake-auth';

const Event = createSentryProjections().Event;
const CONFIG = readConfig(env);
const TOKEN_NAME = 'IRP_SENTRY_READ_TOKEN';
const UPSTREAM_TOKEN = ['sntrys', 'synthetic-only'].join('_');
const EVENT_ID = '1234567890abcdef'.repeat(2);
const ISSUE = {
  id: '32',
  shortId: 'WEB-1',
  title: 'render failed',
  project: { id: '5', slug: 'kilocode-web', name: 'Web' },
  status: 'unresolved',
  count: '9',
  userCount: 2,
  metadata: { type: 'Error' },
};

function stubFetch(...responses: Response[]) {
  return vi.fn<typeof fetch>(async () => {
    const response = responses.shift();
    if (!response) throw new Error('unexpected upstream request');
    return response;
  });
}

async function setup(fetchUpstream: typeof fetch, configured = true) {
  const subject = `sentry-test-${crypto.randomUUID()}`;
  const bundle: BundleResult = {
    status: 'ok',
    workload: 'internal-read-proxy',
    environment: 'development',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets: configured ? { [TOKEN_NAME]: { value: UPSTREAM_TOKEN, version: 1 } } : {},
    missing: configured ? [] : [TOKEN_NAME],
  };
  const getBundle = vi.fn(async () => bundle);
  const testEnv: Env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    STS: {
      getBundle,
      async mintTokens() {
        throw new Error('unexpected STS mint');
      },
    },
  };
  const minted = await tokenLedgerStub(env, CONFIG, 'sentry').mint({
    subject,
    service: 'sentry',
    name: 'Sentry test token',
    ttlDays: 7,
    permissionGeneration: 1,
  });
  if (minted.status !== 'minted') throw new Error(`expected minted, got ${minted.status}`);
  const authDeps = fakeAuthDeps({}, subject);

  return {
    tokenId: minted.summary.tokenId,
    getBundle,
    async post(path: string, body: unknown) {
      const ctx = createExecutionContext();
      const response = await handleRequest(
        new Request(`https://read-proxy.test${path}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${minted.token}`,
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
      return {
        status: response.status,
        text,
        body: InternalReadProxySentryResultSchema.parse(JSON.parse(text)),
      };
    },
  };
}

describe('Sentry internal read proxy', () => {
  function urlOf(input: RequestInfo | URL | undefined): string {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    if (input instanceof Request) return input.url;
    return '';
  }

  it('lists projected projects using the fixed origin and valid next cursor, not the Link URL', async () => {
    const fetchUpstream = stubFetch(
      Response.json(
        [
          {
            id: '5',
            slug: 'kilocode-web',
            name: 'Web',
            platform: 'javascript',
            team: { name: 'private' },
          },
        ],
        {
          headers: {
            Link:
              '<https://ignored.test/prev>; rel="previous"; results="true"; cursor="0:2:1", ' +
              '<https://ignored.test/next?x=a,b>; cursor="0:20:0"; results="true"; rel="next"',
          },
        }
      )
    );
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.sentryProjectsList, { cursor: '0:10:0' });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      status: 'ok',
      durationMs: expect.any(Number),
      rowCount: 1,
      nextCursor: '0:20:0',
      projects: [{ id: '5', slug: 'kilocode-web', name: 'Web', platform: 'javascript' }],
    });
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    const [url, init] = fetchUpstream.mock.calls[0]!;
    expect(urlOf(url)).toBe(
      'https://sentry.io/api/0/organizations/anaconda-nq/projects/?cursor=0%3A10%3A0&collapse=latestDeploys&collapse=unusedFeatures'
    );
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'manual',
      signal: expect.any(AbortSignal),
    });
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe(`Bearer ${UPSTREAM_TOKEN}`);
    expect(headers.get('User-Agent')).toBe('kilo-internal-read-proxy/1.0');
    expect(headers.get('Accept')).toBe('application/json');
  });

  it.each([
    '<https://ignored.test/>; rel="next"; results="true"; cursor="0:20:2"',
    '<https://ignored.test/>; rel="next"; results="false"; cursor="0:20:0"',
    `<https://ignored.test/>; rel="next"; results="true"; cursor="${'9'.repeat(21)}:0:0"`,
    '<https://ignored.test/>; rel="previous"; results="true"; cursor="0:20:0"',
  ])('does not expose a cursor from an unusable Link entry', async link => {
    const proxy = await setup(stubFetch(Response.json([], { headers: { Link: link } })));
    const result = await proxy.post(PATHS.sentryProjectsList, {});
    expect(result.body).toMatchObject({
      status: 'ok',
      projects: [],
      rowCount: 0,
      nextCursor: null,
    });
  });

  it('lists issues with encoded filters and records only projected-response metadata in valid audit events', async () => {
    const fetchUpstream = stubFetch(
      Response.json([
        {
          ...ISSUE,
          project: { ...ISSUE.project, team: 'private' },
          metadata: { ...ISSUE.metadata, arbitrary: 'private' },
          assignedTo: { email: 'private' },
        },
      ]),
      Response.json([ISSUE])
    );
    const proxy = await setup(fetchUpstream);
    const query = `release:"${UPSTREAM_TOKEN}&limit=1#private"`;
    const body = { project: 'kilocode-web', query, statsPeriod: '24h', cursor: '0:8:0', limit: 25 };
    const result = await proxy.post(PATHS.sentryIssuesList, body);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: 'ok', issues: [ISSUE], rowCount: 1 });
    const url = new URL(urlOf(fetchUpstream.mock.calls[0]?.[0]));
    expect(`${url.origin}${url.pathname}`).toBe(
      'https://sentry.io/api/0/organizations/anaconda-nq/issues/'
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ...body,
      limit: '25',
      collapse: 'unhandled',
    });
    expect(url.searchParams.getAll('project')).toEqual([body.project]);
    expect(url.hash).toBe('');
    const otherResult = await proxy.post(PATHS.sentryIssuesList, {
      ...body,
      query: 'is:resolved level:error',
    });
    expect(otherResult.status).toBe(200);

    const events = await queryAuditEvents(env, CONFIG, 'sentry', proxy.tokenId);
    expect(events.map(event => event.type)).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
    const canonical = JSON.stringify({
      operation: 'issues.list',
      project: body.project,
      statsPeriod: body.statsPeriod,
      cursor: body.cursor,
      limit: body.limit,
      query,
      hasQuery: true,
    });
    const metadata = {
      service: 'sentry',
      operation: 'issues.list',
      tokenId: proxy.tokenId,
      requestSha256: await sha256Hex(canonical),
      requestLength: new TextEncoder().encode(canonical).byteLength,
      requestPreview: 'issues.list project=kilocode-web query=?',
      target: 'kilocode-web',
    };
    expect(events[0]?.data.attributes).toEqual(metadata);
    expect(events[1]?.data.attributes).toEqual({
      ...metadata,
      resultStatus: 'ok',
      durationMs: expect.any(Number),
      rowCount: 1,
      bytesOut: new TextEncoder().encode(result.text).byteLength,
    });
    const secondCanonical = JSON.stringify({
      operation: 'issues.list',
      project: body.project,
      statsPeriod: body.statsPeriod,
      cursor: body.cursor,
      limit: body.limit,
      query: 'is:resolved level:error',
      hasQuery: true,
    });
    expect(events[2]?.data.attributes).toEqual({
      ...metadata,
      requestSha256: await sha256Hex(secondCanonical),
      requestLength: new TextEncoder().encode(secondCanonical).byteLength,
    });
    expect(events[2]?.data.attributes?.requestSha256).not.toBe(metadata.requestSha256);
    expect(events.every(isInternalReadProxyAuditEvent)).toBe(true);
    expect(JSON.stringify(events)).not.toContain(UPSTREAM_TOKEN);
  });

  it.each([
    [PATHS.sentryProjectsList, {}, [], 'projects.list', 'org', 0],
    [
      PATHS.sentryIssuesList,
      { project: 'kilo-app', query: '', limit: 100 },
      [],
      'issues.list project=kilo-app query=?',
      'kilo-app',

      0,
    ],
    [PATHS.sentryIssuesGet, { issueId: '32' }, ISSUE, 'issue.get issueId=32', 'org', undefined],
    [PATHS.sentryIssuesEvents, { issueId: '32' }, [], 'issue.events issueId=32', 'org', 0],
    [
      PATHS.sentryEventsGet,
      { project: 'kilocode-web', eventId: EVENT_ID },
      { eventID: EVENT_ID },
      `event.get project=kilocode-web eventId=${EVENT_ID}`,
      'kilocode-web',
      undefined,
    ],
  ] as const)(
    'audits the complete request and outcome metadata for %s',
    async (path, body, payload, requestPreview, target, rowCount) => {
      // issue.events resolves the issue (project allowlist gate) before fetching events.
      const fetchUpstream =
        path === PATHS.sentryIssuesEvents
          ? stubFetch(Response.json(ISSUE), Response.json(payload))
          : stubFetch(Response.json(payload));
      const proxy = await setup(fetchUpstream);
      const result = await proxy.post(path, body);
      expect(result.status).toBe(200);
      if (path === PATHS.sentryIssuesList) {
        const url = new URL(urlOf(fetchUpstream.mock.calls[0]?.[0]));
        expect(Object.fromEntries(url.searchParams)).toEqual({
          project: 'kilo-app',
          query: '',
          limit: '100',
          collapse: 'unhandled',
        });
      }

      const events = await queryAuditEvents(env, CONFIG, 'sentry', proxy.tokenId);
      expect(events.map(event => event.type)).toEqual([
        'ai.kilo.internal_read_proxy.query.admitted',
        'ai.kilo.internal_read_proxy.query.executed',
      ]);
      const metadata = {
        tokenId: proxy.tokenId,
        service: 'sentry',
        operation: requestPreview.split(' ')[0],
        requestSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        requestLength: expect.any(Number),
        requestPreview,
        target,
      };
      expect(events[0]?.data.attributes).toEqual(metadata);
      expect(events[1]?.data.attributes).toEqual({
        ...metadata,
        durationMs: expect.any(Number),
        resultStatus: 'ok',
        bytesOut: new TextEncoder().encode(result.text).byteLength,
        ...(rowCount === undefined ? {} : { rowCount }),
      });
      expect(events.every(isInternalReadProxyAuditEvent)).toBe(true);
    }
  );

  it('discards structured-query hits from other projects and issues with unknown project scope', async () => {
    const crossProject = { ...ISSUE, project: { ...ISSUE.project, slug: 'other' } };
    const unscoped = { ...ISSUE, id: '98', project: undefined };
    const proxy = await setup(
      stubFetch(Response.json([crossProject]), Response.json([crossProject, ISSUE, unscoped]))
    );
    const directHit = await proxy.post(PATHS.sentryIssuesList, {
      project: 'kilocode-web',
      query: 'is:unresolved',
    });
    const mixedPage = await proxy.post(PATHS.sentryIssuesList, { project: 'kilocode-web' });
    expect(directHit.body).toMatchObject({ status: 'ok', issues: [], rowCount: 0 });
    expect(mixedPage.body).toMatchObject({ status: 'ok', issues: [ISSUE], rowCount: 1 });
  });

  it('scopes an omitted project to the upstream allowlist and still filters a mixed page', async () => {
    const credentialSlug = ['app', 'sntrys', 'q'.repeat(20)].join('-');
    const upstream = Response.json([
      ISSUE,
      { ...ISSUE, id: '98', project: { ...ISSUE.project, slug: credentialSlug } },
    ]);
    const fetchUpstream = stubFetch(upstream);
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.sentryIssuesList, { query: 'is:unresolved' });
    const url = new URL(urlOf(fetchUpstream.mock.calls[0]?.[0]));
    expect(url.searchParams.getAll('project')).toEqual(
      INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS
    );
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: 'ok', issues: [ISSUE], rowCount: 1 });
    expect(result.text).not.toContain(credentialSlug);
  });

  it('redacts canonical credential prefixes in audited environment fields', async () => {
    const environment = ['phx', 'fixture'].join('_');
    const proxy = await setup(stubFetch(Response.json([ISSUE])));
    const result = await proxy.post(PATHS.sentryIssuesList, {
      project: 'kilocode-web',
      environment,
    });
    expect(result.status).toBe(200);
    const events = await queryAuditEvents(env, CONFIG, 'sentry', proxy.tokenId);
    const audit = JSON.stringify(events);
    expect(audit).toContain('environment=[secret]');
    expect(audit).not.toContain(environment);
  });

  it('rejects credential-shaped and other non-allowlisted project slugs before any upstream call', async () => {
    const project = ['app', 'sntrys', 'local-fixture'].join('_');
    const fetchUpstream = stubFetch(Response.json([]));
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.sentryIssuesList, { project });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ status: 'invalid_request' });
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect(result.text).not.toContain(project);
    const events = await queryAuditEvents(env, CONFIG, 'sentry', proxy.tokenId);
    expect(JSON.stringify(events)).not.toContain(project);
  });

  it.each([['_web'], ['-web'], ['12345'], [['app', 'sk', 'q'.repeat(20)].join('-')], ['other']])(
    'rejects the non-allowlisted caller project slug %s with no upstream call or disclosure',
    async project => {
      const proxy = await setup(stubFetch(Response.json([])));
      const result = await proxy.post(PATHS.sentryIssuesList, { project });
      expect(result.status).toBe(400);
      expect(result.text).not.toContain(project);
    }
  );

  it('filters projects.list and issue.get to the server project allowlist', async () => {
    const other = { ...ISSUE, project: { ...ISSUE.project, slug: 'other' } };
    const proxy = await setup(
      stubFetch(
        Response.json([
          { id: '5', slug: 'kilocode-web', name: 'Web', platform: 'javascript' },
          { id: '9', slug: 'other', name: 'Other', platform: 'javascript' },
        ]),
        Response.json(other)
      )
    );
    const projects = await proxy.post(PATHS.sentryProjectsList, {});
    expect(projects.status).toBe(200);
    expect(projects.body).toMatchObject({
      status: 'ok',
      projects: [{ id: '5', slug: 'kilocode-web', name: 'Web' }],
      rowCount: 1,
    });
    const issue = await proxy.post(PATHS.sentryIssuesGet, { issueId: '32' });
    expect(issue.status).toBe(404);
    expect(issue.body).toEqual({ status: 'not_found' });
  });

  it('gets numeric and short IDs through different fixed organization-scoped endpoints', async () => {
    const fetchUpstream = stubFetch(
      Response.json(ISSUE),
      Response.json({ group: ISSUE, organizationSlug: 'private' })
    );
    const proxy = await setup(fetchUpstream);
    for (const id of [{ issueId: ISSUE.id }, { shortId: ISSUE.shortId }]) {
      const result = await proxy.post(PATHS.sentryIssuesGet, id);
      expect(result.body).toEqual({ status: 'ok', durationMs: expect.any(Number), issue: ISSUE });
    }
    expect(fetchUpstream.mock.calls.map(([url]) => urlOf(url))).toEqual([
      'https://sentry.io/api/0/organizations/anaconda-nq/issues/32/?collapse=release&collapse=tags&collapse=stats',
      'https://sentry.io/api/0/organizations/anaconda-nq/shortids/WEB-1/',
    ]);
  });

  it('lists events for an issue using per_page and a cursor and strips event internals', async () => {
    const fetchUpstream = stubFetch(
      Response.json(ISSUE),
      Response.json([{ eventID: EVENT_ID, user: { email: 'private' } }])
    );
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.sentryIssuesEvents, {
      issueId: '32',
      cursor: '0:8:0',
      limit: 3,
    });
    expect(result.body).toEqual({
      status: 'ok',
      durationMs: expect.any(Number),
      rowCount: 1,
      nextCursor: null,
      events: [{ eventID: EVENT_ID }],
    });
    expect(urlOf(fetchUpstream.mock.calls[1]?.[0])).toBe(
      'https://sentry.io/api/0/organizations/anaconda-nq/issues/32/events/?cursor=0%3A8%3A0&per_page=3'
    );
  });

  it('fetches events only after the issue allowlist lookup succeeds', async () => {
    const calls: string[] = [];
    let eventsStartedBeforeIssueResolved = false;
    const fetchMock = vi.fn<typeof fetch>(async input => {
      const url = urlOf(input);
      calls.push(url);
      if (url.includes('/events/')) {
        return Response.json([{ eventID: EVENT_ID, title: 'boom' }]);
      }
      await Promise.resolve();
      eventsStartedBeforeIssueResolved = calls.some(call => call.includes('/events/'));
      return Response.json(ISSUE);
    });
    const proxy = await setup(fetchMock);
    const result = await proxy.post(PATHS.sentryIssuesEvents, { issueId: '32' });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'ok',
      events: [{ eventID: EVENT_ID, title: 'boom' }],
    });
    expect(eventsStartedBeforeIssueResolved).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('/organizations/anaconda-nq/issues/32/');
    expect(calls[0]).not.toContain('/events/');
    expect(calls[1]).toContain('/organizations/anaconda-nq/issues/32/events/');
  });

  it.each([
    {
      name: 'an upstream 404',
      issue: () => new Response('{}', { status: 404 }),
      expectedStatus: 404,
      expectedBody: { status: 'not_found' },
    },
    {
      name: 'an out-of-allowlist issue project',
      issue: () => Response.json({ ...ISSUE, project: { ...ISSUE.project, slug: 'other' } }),
      expectedStatus: 404,
      expectedBody: { status: 'not_found' },
    },
    {
      name: 'an upstream server error',
      issue: () => new Response('{}', { status: 500 }),
      expectedStatus: 503,
      expectedBody: { status: 'unavailable', retryAfterSeconds: 10 },
    },
    {
      name: 'malformed issue JSON',
      issue: () => new Response('{', { status: 200 }),
      expectedStatus: 503,
      expectedBody: { status: 'unavailable', retryAfterSeconds: 10 },
    },
    {
      name: 'an issue schema mismatch',
      issue: () =>
        Response.json({ id: 32, project: { id: '5', slug: 'kilocode-web', name: 'Web' } }),
      expectedStatus: 503,
      expectedBody: { status: 'unavailable', retryAfterSeconds: 10 },
    },
  ])(
    'fails closed without fetching events on $name',
    async ({ issue, expectedStatus, expectedBody }) => {
      let eventsRequested = false;
      const fetchMock = vi.fn<typeof fetch>(input => {
        const url = urlOf(input);
        if (url.includes('/events/')) {
          eventsRequested = true;
          return Promise.resolve(Response.json([]));
        }
        return Promise.resolve(issue());
      });
      const proxy = await setup(fetchMock);
      const result = await proxy.post(PATHS.sentryIssuesEvents, { issueId: '32' });
      expect(result.status).toBe(expectedStatus);
      expect(result.body).toEqual(expectedBody);
      expect(eventsRequested).toBe(false);
    }
  );

  it('aborts a streaming response body and fails closed when the request is cancelled', async () => {
    const controller = new AbortController();
    let cancelled = false;
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(streamController) {
        pulls += 1;
        if (pulls === 1) {
          streamController.enqueue(new TextEncoder().encode('['));
          return;
        }
        return new Promise(() => {});
      },
      cancel() {
        cancelled = true;
      },
    });
    const pending = readSentryResponse(
      {
        fetchImpl: (async () => new Response(body)) as typeof fetch,
        url: new URL('https://upstream.test/issues/32/events/'),
        token: 'synthetic-token',
      },
      1024,
      Date.now() + 5000,
      controller.signal
    );
    await vi.waitFor(() => expect(pulls).toBeGreaterThanOrEqual(1));
    controller.abort();
    const raw = await pending;
    expect(raw.ok).toBe(false);
    expect(cancelled).toBe(true);
    expect(raw).toEqual({
      ok: false,
      refusal: { status: 'unavailable', retryAfterSeconds: 10 },
    });
  });

  it('cancels an already-aborted response body without reading it', async () => {
    const controller = new AbortController();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const raw = await readSentryResponse(
      {
        fetchImpl: (async () => {
          controller.abort();
          return new Response(body);
        }) as typeof fetch,
        url: new URL('https://upstream.test/issues/32/'),
        token: 'synthetic-token',
      },
      1024,
      Date.now() + 1000,
      controller.signal
    );
    await Promise.resolve();
    expect(raw.ok).toBe(false);
    expect(cancelled).toBe(true);
  });

  it('gets an event without releasing request, user, or arbitrary data and redacts retained strings', async () => {
    const privateText = 'private fixture';
    const email = 'reader@example.test';
    const cookie = `Cookie: session=${privateText}; secondary=${privateText}`;
    const opaque = 'opaque-abc123';
    const jsonCookie = JSON.stringify({ Cookie: `session=${opaque}` });
    const jsonAuth = JSON.stringify({ Authorization: `Opaque "${opaque}"` });
    const message = 'failed at 10.1.2.3';
    const fetchUpstream = stubFetch(
      Response.json({
        eventID: EVENT_ID,
        release: { version: 'app@1.2.3', ref: privateText },
        request: { headers: { cookie: privateText }, data: privateText },
        user: { email: privateText },
        contexts: { user: { email: privateText } },
        extra: { payload: privateText },
        fingerprint: [privateText],
        sdk: { name: privateText },
        tags: [
          { key: 'environment', value: 'development', internal: privateText },
          { key: 'transaction', value: `${message} for ${email}\n${cookie}` },
          { key: 'user.email', value: privateText },
        ],
        entries: [
          { type: 'request', data: { cookies: privateText } },
          {
            type: 'message',
            data: {
              formatted: `${message} with Bearer ${UPSTREAM_TOKEN} and ${email}\n${cookie}\n${jsonCookie}`,
              params: [privateText],
            },
          },
          {
            type: 'exception',
            data: {
              values: [
                {
                  type: 'NetworkError',
                  value: `${message} with ${UPSTREAM_TOKEN} and ${email}\nx-api-key=${privateText}\nset-cookie: sid=${privateText}; path=/\n${jsonCookie}\n${jsonAuth}`,
                  stacktrace: {
                    frames: [
                      {
                        filename: 'worker.ts',
                        lineNo: 20,
                        context: [[20, privateText]],
                        contextLine: privateText,
                        vars: { payload: privateText },
                      },
                      { filename: 'legacy.ts', context: null, contextLine: null },
                    ],
                  },
                },
              ],
            },
          },
          {
            type: 'breadcrumbs',
            data: { values: [{ category: 'console', message, data: { payload: privateText } }] },
          },
        ],
      })
    );
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.sentryEventsGet, {
      project: 'kilocode-web',
      eventId: EVENT_ID,
    });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      status: 'ok',
      durationMs: expect.any(Number),
      event: {
        eventID: EVENT_ID,
        release: 'app@1.2.3',
        environment: 'development',
        message:
          'failed at [ip] with Bearer [secret] and [email]\n[secret]\n{"[redacted-header]":"[secret]"}',
        tags: [
          { key: 'environment', value: 'development' },
          { key: 'transaction', value: 'failed at [ip] for [email]\n[secret]' },
        ],
        exception: {
          values: [
            {
              type: 'NetworkError',
              value:
                'failed at [ip] with [secret] and [email]\n[secret]\n[secret]\n{"[redacted-header]":"[secret]"}\n{"[redacted-header]":"[secret]"}',
              stacktrace: {
                frames: [{ filename: 'worker.ts', lineNo: 20 }, { filename: 'legacy.ts' }],
              },
            },
          ],
        },
        breadcrumbs: [{ category: 'console', message: 'failed at [ip]' }],
      },
    });
    expect(result.text).not.toContain(privateText);
    expect(result.text).not.toContain(email);
    expect(result.text).not.toContain(opaque);
    expect(urlOf(fetchUpstream.mock.calls[0]?.[0])).toBe(
      `https://sentry.io/api/0/projects/anaconda-nq/kilocode-web/events/${EVENT_ID}/`
    );
  });

  it('scrubs header pairs, Python dictionaries, arrays, and malformed quoted values', () => {
    const marker = 'opaque-fixture';
    const message = [
      JSON.stringify(['cookie', marker]),
      `{'Cookie': 'session=${marker}'}`,
      JSON.stringify({ 'Set-Cookie': ['a=1', ['b=2', marker]] }),
      `Authorization: Token ${marker}`,
      `"token":"${marker}`,
      'after malformed line',
    ].join('\n');
    // Unterminated quoted secret values intentionally scrub across newlines so multiline
    // secrets cannot leak line 2+.
    expect(Event.parse({ eventID: EVENT_ID, message }).message).toBe(
      [
        '["[redacted-header]","[secret]"]',
        '{"[redacted-header]":"[secret]"}',
        '{"[redacted-header]":"[secret]"}',
        'Authorization: [secret]',
        '"[redacted-header]":"[secret]"',
      ].join('\n')
    );
    const secretFields = [
      'api_key',
      'access_token',
      'refresh_token',
      'client_secret',
      'password',
      'passwd',
      'private_key',
      'secret',
      'token',
      'cookie',
      'set-cookie',
      'authorization',
      'x-api-key',
      'x-auth-token',
    ];
    for (const field of secretFields) {
      const title = JSON.stringify({ [field]: marker, status: 'failed' });
      expect(Event.parse({ eventID: EVENT_ID, title }).title).toBe(
        '{"[redacted-header]":"[secret]","status":"failed"}'
      );
    }
    for (const raw of [
      `token: Bearer ${marker}`,
      `authorization=Bearer ${marker}`,
      `"token": Bearer ${marker}`,
      `('cookie', '${marker}')`,
    ]) {
      const scrubbed = Event.parse({ eventID: EVENT_ID, message: raw }).message ?? '';
      expect(scrubbed).not.toContain(marker);
    }
  });

  it('redacts credential-named fields shared with the upstream redactor', () => {
    const marker = 'opaque-fixture';
    const credentialFields = [
      'credential',
      'passphrase',
      'connection_string',
      'database_url',
      'dsn',
      'encryption_key',
      'auth_header',
      'bearer',
      'pat',
      'session',
    ];
    for (const field of credentialFields) {
      const payload = JSON.stringify({ [field]: marker, status: 'failed' });
      const tuple = `(${JSON.stringify(field)}, ${JSON.stringify(marker)})`;
      expect(Event.parse({ eventID: EVENT_ID, title: payload }).title, field).toBe(
        '{"[redacted-header]":"[secret]","status":"failed"}'
      );
      expect(
        Event.parse({ eventID: EVENT_ID, message: JSON.stringify([field, marker]) }).message,
        field
      ).toBe('["[redacted-header]","[secret]"]');
      expect(Event.parse({ eventID: EVENT_ID, message: tuple }).message, field).toBe(
        '("[redacted-header]","[secret]")'
      );
      expect(
        Event.parse({ eventID: EVENT_ID, message: `${field}: ${marker}` }).message,
        field
      ).not.toContain(marker);
      expect(
        Event.parse({ eventID: EVENT_ID, message: `${field}=${marker}` }).message,
        field
      ).not.toContain(marker);
    }
  });

  it('redacts dotted and camelCase session keys', () => {
    const marker = 'opaque-fixture';
    for (const key of ['req.session', 'auth.bearer', 'auth.pat', 'userSession']) {
      expect(
        Event.parse({ eventID: EVENT_ID, message: `${key}: ${marker}` }).message,
        key
      ).not.toContain(marker);
      expect(
        Event.parse({ eventID: EVENT_ID, message: JSON.stringify({ [key]: marker }) }).message,
        key
      ).not.toContain(marker);
    }
  });

  it('redacts dotted multi-word and camelCase secret-bearing metric keys', () => {
    const marker = 'opaque-fixture';
    for (const key of [
      'api.key',
      'private.key',
      'encryption.key',
      'auth.header',
      'set.cookie',
      'connection.string',
      'database.url',
      'passphraseCount',
      'apiKeyTotal',
      'privateKeySum',
      'authHeaderCount',
      'connectionStringTotal',
      'sessionKeyTotal',
    ]) {
      expect(
        Event.parse({ eventID: EVENT_ID, message: `${key}: ${marker}` }).message,
        key
      ).not.toContain(marker);
      expect(
        Event.parse({ eventID: EVENT_ID, message: JSON.stringify({ [key]: marker }) }).message,
        key
      ).not.toContain(marker);
    }
  });

  it('redacts encoded and internationalized email addresses but preserves numeric release versions', () => {
    const emails = 'élise%40intranet 汉字@例子.公司 dev@localhost dev@build.local';
    expect(Event.parse({ eventID: EVENT_ID, message: emails, release: 'app@1.2.3' })).toMatchObject(
      {
        message: '[email] [email] [email] [email]',
        release: 'app@1.2.3',
      }
    );
  });

  it('scrubs punycode and overlapping email addresses in Sentry messages', () => {
    expect(
      Event.parse({
        eventID: EVENT_ID,
        message: 'person@example.xn--p1ai user@host@example.com a@b@c@example.com web@2.0.0-beta.1',
      })
    ).toMatchObject({
      message: '[email] user@[email] a@b@[email] web@2.0.0-beta.1',
    });
  });

  it('redacts multiline, escaped-quote, PEM, session, and jwt secrets in event text', () => {
    const marker = 'opaque-marker-value';
    const pem = ['-----BEGIN PRIVATE KEY-----', marker, '-----END PRIVATE KEY-----', 'after'].join(
      '\n'
    );
    for (const raw of [
      pem,
      `password: "line1\n${marker}\nline3" tail`,
      `\\"password\\":\\"${marker} tail\\"`,
      `session_id: "${marker}"`,
      `jwt: "${marker}"`,
      `-----BEGIN RSA PRIVATE KEY-----\n${marker}`,
    ]) {
      const scrubbed = Event.parse({ eventID: EVENT_ID, message: raw }).message ?? '';
      expect(scrubbed, raw).not.toContain(marker);
    }
    expect(Event.parse({ eventID: EVENT_ID, message: pem }).message).toContain('after');
  });

  it('redacts many PEM blocks in one text and keeps the text between them', () => {
    const marker = 'opaque-marker-value';
    const pemBlock =
      '-----BEGIN PRIVATE' + ' KEY-----\n' + marker + '\n-----END PRIVATE' + ' KEY-----';
    const blocks = Array.from(
      { length: 200 },
      (_, index) => `before-${index} ${pemBlock} after-${index}`
    );
    const scrubbed =
      Event.parse({ eventID: EVENT_ID, message: blocks.join('\nmid\n') }).message ?? '';
    expect(scrubbed).not.toContain(marker);
    expect(scrubbed.match(/\[secret\]/g)).toHaveLength(200);
    expect(scrubbed).toContain('before-0 ');
    expect(scrubbed).toContain(' after-199');
    expect(scrubbed).toContain('\nmid\n');
    // An unterminated final block still drops its tail.
    const unterminated = Event.parse({
      eventID: EVENT_ID,
      message: `keep ${'-----BEGIN PRIVATE' + ' KEY-----'}\n${marker}`,
    }).message;
    expect(unterminated).toBe('keep [secret]');
  });

  it('scans a 50 KB unterminated quoted array within the CPU budget', async () => {
    const message = `"cookie":[${'"a'.repeat(25_000)}`;
    const started = performance.now();
    const result = Event.parse({ eventID: EVENT_ID, message });
    // Workerd updates its clock after yielding.
    await scheduler.wait(0);
    expect(performance.now() - started).toBeLessThan(50);
    expect(result.message).toBe('"[redacted-header]":"[secret]"');
  });

  it('rejects invalid cursors, IDs and unknown keys before reading the secret', async () => {
    const fetchUpstream = stubFetch();
    const proxy = await setup(fetchUpstream);
    for (const [path, body] of [
      [PATHS.sentryProjectsList, { cursor: '-1:0:1' }],
      [PATHS.sentryIssuesList, { organization: 'other' }],
      [PATHS.sentryIssuesGet, { shortId: 'WEB-1', issueId: '32' }],
      [PATHS.sentryIssuesGet, { shortId: `WEB-${'X'.repeat(500)}` }],
      [PATHS.sentryIssuesEvents, { issueId: '32/../events' }],
      [PATHS.sentryEventsGet, { project: 'kilocode-web', eventId: EVENT_ID.toUpperCase() }],
    ] as const) {
      const res = await proxy.post(path, body);
      expect(res.status).toBe(400);
      expect(res.body.status).toBe('invalid_request');
    }
    expect(proxy.getBundle).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('does not fetch Sentry or admit a query when the upstream token is missing', async () => {
    const fetchUpstream = stubFetch();
    const proxy = await setup(fetchUpstream, false);
    const result = await proxy.post(PATHS.sentryProjectsList, {});
    expect(result.status).toBe(503);
    expect(result.body).toEqual({ status: 'not_configured' });
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect(await queryAuditEvents(env, CONFIG, 'sentry', proxy.tokenId)).toEqual([]);
  });

  it('cancels a streaming response over 2 MiB and returns no payload', async () => {
    const cancel = vi.fn();
    const chunk = new Uint8Array(1024 * 1024);
    const fetchUpstream = stubFetch(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(chunk);
          },
          cancel,
        })
      )
    );
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.sentryProjectsList, {});
    expect(result.status).toBe(502);
    expect(result.body).toEqual({ status: 'response_too_large' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(['invalid JSON', 'projection mismatch', 'throwing fetch'] as const)(
    'fails closed and audits the refusal on %s',
    async mode => {
      const privateText = 'private fixture';
      const fetchUpstream =
        mode === 'invalid JSON'
          ? stubFetch(new Response(privateText))
          : mode === 'projection mismatch'
            ? stubFetch(Response.json({ unexpected: privateText }))
            : vi.fn<typeof fetch>().mockRejectedValue(new Error(privateText));
      const proxy = await setup(fetchUpstream);
      const result = await proxy.post(PATHS.sentryProjectsList, {});
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
      const events = await queryAuditEvents(env, CONFIG, 'sentry', proxy.tokenId);
      expect(events.map(event => event.type)).toEqual([
        'ai.kilo.internal_read_proxy.query.admitted',
        'ai.kilo.internal_read_proxy.query.failed',
      ]);
      expect(events[1]?.data.attributes).toMatchObject({
        operation: 'projects.list',
        resultStatus: 'unavailable',
        bytesOut: new TextEncoder().encode(result.text).byteLength,
      });
      expect(events.every(isInternalReadProxyAuditEvent)).toBe(true);
      expect(JSON.stringify(events)).not.toContain(privateText);
    }
  );

  it('does not follow a redirect or expose upstream error bodies', async () => {
    const fetchUpstream = stubFetch(
      new Response(UPSTREAM_TOKEN, { status: 302, headers: { Location: 'https://ignored.test/' } }),
      new Response(UPSTREAM_TOKEN, { status: 404 })
    );
    const proxy = await setup(fetchUpstream);
    const redirect = await proxy.post(PATHS.sentryProjectsList, {});
    const missing = await proxy.post(PATHS.sentryIssuesGet, { issueId: '32' });
    expect(redirect.status).toBe(503);
    expect(redirect.body).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ status: 'not_found' });
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
  });

  it('rejects PII-bearing Sentry search filter keys (including quote-adjacency/unterminated-quote bypasses) and hashes raw query text', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json([]));
    const proxy = await setup(fetchUpstream);
    for (const badQuery of [
      'user.email:alice@example.com',
      'has:user.ip',
      'release:"x"user.email:alice@example.com',
      'release:1.0" user.email:alice@example.com',
      'release:"a\\" user.email:alice@example.com',
      'release:"a\\\\" " user.email:alice@example.com "',
      'second term',
      '"quoted free text"',
      'is:unresolved AND',
    ]) {
      const rejected = await proxy.post(PATHS.sentryIssuesList, { query: badQuery });
      expect(rejected.status, badQuery).toBe(400);
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
    const first = await proxy.post(PATHS.sentryIssuesList, { query: 'is:unresolved level:error' });
    const second = await proxy.post(PATHS.sentryIssuesList, { query: 'is:resolved level:warning' });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const events = (await queryAuditEvents(env, CONFIG, 'sentry', proxy.tokenId)).filter(
      e => e.type === 'ai.kilo.internal_read_proxy.query.admitted'
    );
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events[0]?.data.attributes?.requestSha256).not.toBe(
      events[1]?.data.attributes?.requestSha256
    );
    expect(events[0]?.data.attributes?.requestPreview).toContain('query=?');
  });

  it('forwards environment/start/end on issues.list and environment/start/end/full on issue.events', async () => {
    const start = '2026-01-01T00:00:00.000Z';
    const end = '2026-01-08T00:00:00.000Z';
    const fetchUpstream = stubFetch(
      Response.json([ISSUE]),
      Response.json(ISSUE),
      Response.json([{ eventID: EVENT_ID, title: 'boom' }])
    );
    const proxy = await setup(fetchUpstream);
    const issues = await proxy.post(PATHS.sentryIssuesList, {
      project: 'kilocode-web',
      environment: 'production',
      start,
      end,
      limit: 5,
    });
    expect(issues.status).toBe(200);
    const issuesUrl = new URL(urlOf(fetchUpstream.mock.calls[0]?.[0]));
    expect(issuesUrl.searchParams.get('environment')).toBe('production');
    expect(issuesUrl.searchParams.get('start')).toBe(start);
    expect(issuesUrl.searchParams.get('end')).toBe(end);
    const events = await proxy.post(PATHS.sentryIssuesEvents, {
      issueId: '32',
      environment: 'production',
      start,
      end,
      full: true,
      limit: 5,
    });
    expect(events.status).toBe(200);
    const eventsUrl = new URL(urlOf(fetchUpstream.mock.calls[2]?.[0]));
    expect(eventsUrl.pathname).toBe('/api/0/organizations/anaconda-nq/issues/32/events/');
    expect(eventsUrl.searchParams.get('environment')).toBe('production');
    expect(eventsUrl.searchParams.get('start')).toBe(start);
    expect(eventsUrl.searchParams.get('end')).toBe(end);
    expect(eventsUrl.searchParams.get('full')).toBe('true');
    expect(eventsUrl.searchParams.get('per_page')).toBe('5');
  });

  it('projects groupID/projectID, the standalone stacktrace, and only crashed/current threads', async () => {
    const frame = (filename: string, extra: Record<string, unknown> = {}) => ({
      filename,
      function: 'run',
      lineNo: 3,
      inApp: true,
      absPath: '/home/private/build-machine/app.ts',
      vars: { secret: 'frame-var-value' },
      ...extra,
    });
    const fetchUpstream = stubFetch(
      Response.json(ISSUE),
      Response.json([
        {
          eventID: EVENT_ID,
          groupID: '42',
          projectID: 7,
          entries: [
            {
              type: 'exception',
              data: {
                values: [
                  { type: 'Error', value: 'boom', stacktrace: { frames: [frame('exception.ts')] } },
                ],
              },
            },
            { type: 'stacktrace', data: { frames: [frame('standalone.ts')] } },
            {
              type: 'threads',
              data: {
                values: [
                  { crashed: false, current: false, stacktrace: { frames: [frame('skip.ts')] } },
                  { crashed: true, current: false, stacktrace: { frames: [frame('crash.ts')] } },
                  { crashed: false, current: true, stacktrace: { frames: [frame('current.ts')] } },
                ],
              },
            },
          ],
        },
      ])
    );
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.sentryIssuesEvents, { issueId: '32', full: true });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'ok',
      events: [
        {
          eventID: EVENT_ID,
          groupID: '42',
          projectID: '7',
          stacktrace: { frames: [{ filename: 'standalone.ts' }] },
          threads: [
            { crashed: true, current: false, stacktrace: { frames: [{ filename: 'crash.ts' }] } },
            { crashed: false, current: true, stacktrace: { frames: [{ filename: 'current.ts' }] } },
          ],
        },
      ],
    });
    expect(result.text).not.toContain('skip.ts');
    expect(result.text).not.toContain('absPath');
    expect(result.text).not.toContain('/home/private');
    expect(result.text).not.toContain('frame-var-value');
    expect(result.text).not.toContain('vars');
  });

  it('skips stacktrace projection for discarded threads and redacts retained frames', async () => {
    const fetchUpstream = stubFetch(
      Response.json(ISSUE),
      Response.json([
        {
          eventID: EVENT_ID,
          entries: [
            {
              type: 'threads',
              data: {
                values: [
                  {
                    crashed: false,
                    current: false,
                    stacktrace: { frames: 'not-an-array' },
                  },
                  {
                    crashed: true,
                    current: false,
                    stacktrace: {
                      frames: [
                        {
                          filename: 'crash.ts',
                          function: '{"password":"hunter2"}',
                          lineNo: 1,
                        },
                      ],
                    },
                  },
                  { crashed: true, current: false, stacktrace: { frames: 'malformed' } },
                  { crashed: false, current: true },
                ],
              },
            },
          ],
        },
      ])
    );
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.sentryIssuesEvents, { issueId: '32', full: true });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'ok',
      events: [
        {
          threads: [
            {
              crashed: true,
              current: false,
              stacktrace: {
                frames: [
                  {
                    filename: 'crash.ts',
                    function: '{"[redacted-header]":"[secret]"}',
                  },
                ],
              },
            },
            { crashed: true, current: false },
            { crashed: false, current: true },
          ],
        },
      ],
    });
    expect(result.text).not.toContain('hunter2');
    expect(result.body.status).toBe('ok');
    if (result.body.status === 'ok' && 'events' in result.body) {
      const event = result.body.events[0];
      const threads =
        event !== null && typeof event === 'object' && 'threads' in event
          ? event.threads
          : undefined;
      expect(Array.isArray(threads)).toBe(true);
      if (Array.isArray(threads)) {
        expect(threads).toHaveLength(3);
        expect(threads[1]).toEqual({ crashed: true, current: false });
      }
    }
  });

  it('redacts an IPv4 immediately following an email address without skipping the second pass', async () => {
    const fetchUpstream = stubFetch(
      Response.json(ISSUE),
      Response.json([
        {
          eventID: EVENT_ID,
          title: 'hit alice@example.com10.0.0.1 and person@example.com192.0.2.1',
          message: 'src=alice@example.com10.0.0.1',
        },
      ])
    );
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.sentryIssuesEvents, { issueId: '33', full: true });
    expect(result.status).toBe(200);
    expect(result.text).not.toContain('10.0.0.1');
    expect(result.text).not.toContain('192.0.2.1');
    expect(result.text).not.toContain('alice@example.com');
    expect(result.body).toMatchObject({
      status: 'ok',
      events: [
        {
          title: 'hit [email][ip] and [email][ip]',
          message: 'src=[email][ip]',
        },
      ],
    });
  });

  it('release.get returns only version, dateCreated, and lastCommit.id, audited as release.get', async () => {
    const fetchUpstream = stubFetch(
      Response.json({
        version: 'v1.2.3',
        projects: [{ slug: 'kilocode-web' }],
        dateCreated: '2026-01-01T00:00:00.000Z',
        lastCommit: {
          id: 'abc123',
          author: { email: 'dev@example.com', name: 'Dev' },
          message: 'commit message secret',
        },
        unrelated: 'drop-me',
      }),
      Response.json({
        version: 'v0.0.1',
        projects: [{ slug: 'kilocode-web' }],
        dateCreated: null,
        lastCommit: null,
      })
    );
    const proxy = await setup(fetchUpstream);
    const found = await proxy.post(PATHS.sentryReleasesGet, { version: 'v1.2.3' });
    expect(found.status).toBe(200);
    expect(found.body).toMatchObject({
      status: 'ok',
      release: {
        version: 'v1.2.3',
        dateCreated: '2026-01-01T00:00:00.000Z',
        lastCommit: { id: 'abc123' },
      },
    });
    expect(found.text).not.toContain('dev@example.com');
    expect(found.text).not.toContain('commit message secret');
    expect(found.text).not.toContain('drop-me');
    const releaseUrl = new URL(urlOf(fetchUpstream.mock.calls[0]?.[0]));
    expect(releaseUrl.pathname).toBe('/api/0/organizations/anaconda-nq/releases/v1.2.3/');
    const missingCommit = await proxy.post(PATHS.sentryReleasesGet, { version: 'v0.0.1' });
    expect(missingCommit.body).toMatchObject({
      status: 'ok',
      release: { version: 'v0.0.1', lastCommit: null },
    });
    const events = await queryAuditEvents(env, CONFIG, 'sentry', proxy.tokenId);
    expect(events.map(event => event.type)).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
    expect(events.every(event => event.data.attributes.operation === 'release.get')).toBe(true);
    expect(events.every(isInternalReadProxyAuditEvent)).toBe(true);
  });

  it('release.get answers not_found for an out-of-scope release, like a missing one', async () => {
    const proxy = await setup(
      stubFetch(
        Response.json({
          version: 'v1.2.3',
          projects: [{ slug: 'other' }],
          lastCommit: { id: 'abc123' },
        })
      )
    );
    const result = await proxy.post(PATHS.sentryReleasesGet, { version: 'v1.2.3' });
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ status: 'not_found' });
    expect(result.text).not.toContain('abc123');
  });

  it('does not expose a next cursor when project filtering dropped every issue', async () => {
    const fetchUpstream = stubFetch(
      Response.json([{ ...ISSUE, project: { ...ISSUE.project, slug: 'other' } }], {
        headers: {
          Link: '<https://ignored.test/next>; rel="next"; results="true"; cursor="0:20:0"',
        },
      })
    );
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.sentryIssuesList, {});
    expect(result.body).toMatchObject({
      status: 'ok',
      issues: [],
      rowCount: 0,
      nextCursor: null,
    });
  });

  it('release.get maps an upstream 404 to not_found', async () => {
    const proxy = await setup(stubFetch(new Response('missing', { status: 404 })));
    const result = await proxy.post(PATHS.sentryReleasesGet, { version: 'v9.9.9' });
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ status: 'not_found' });
  });

  it('never records raw caller release strings in audit previews', async () => {
    const fetchUpstream = stubFetch(
      Response.json({
        version: 'alice@example.com',
        projects: [{ slug: 'kilocode-web' }],
        dateCreated: null,
        lastCommit: null,
      }),
      Response.json({
        version: 'kilo-app@1.2.3',
        projects: [{ slug: 'kilocode-web' }],
        dateCreated: null,
        lastCommit: null,
      }),
      Response.json({
        version: 'cloud-agent-wrapper@abcdef0123456789abcdef0123456789abcdef01',
        projects: [{ slug: 'kilocode-web' }],
        dateCreated: null,
        lastCommit: null,
      })
    );
    const proxy = await setup(fetchUpstream);
    const emailVersion = await proxy.post(PATHS.sentryReleasesGet, {
      version: 'alice@example.com',
    });
    expect(emailVersion.status).toBe(200);
    const semverVersion = await proxy.post(PATHS.sentryReleasesGet, { version: 'kilo-app@1.2.3' });
    expect(semverVersion.status).toBe(200);
    const shaVersion = await proxy.post(PATHS.sentryReleasesGet, {
      version: 'cloud-agent-wrapper@abcdef0123456789abcdef0123456789abcdef01',
    });
    expect(shaVersion.status).toBe(200);
    const events = (await queryAuditEvents(env, CONFIG, 'sentry', proxy.tokenId)).filter(
      event => event.type === 'ai.kilo.internal_read_proxy.query.admitted'
    );
    expect(events).toHaveLength(3);
    expect(events[0]?.data.attributes.requestPreview).toContain('version=?');
    expect(events[1]?.data.attributes.requestPreview).toContain('version=?');
    expect(events[2]?.data.attributes.requestPreview).toContain('version=?');
    for (const event of events) {
      expect(event.data.attributes.requestPreview).not.toContain('cloud-agent-wrapper@');
      expect(event.data.attributes.requestPreview).not.toContain('kilo-app@');
    }
    expect(JSON.stringify(events)).not.toContain('alice@example.com');
    expect(events.every(isInternalReadProxyAuditEvent)).toBe(true);
  });

  it('full:true accepts a 3 MiB upstream body with a small projection; non-full refuses above 2 MiB', async () => {
    const padded = new Response(
      JSON.stringify([
        {
          eventID: EVENT_ID,
          title: 'boom',
          context: { pad: 'x'.repeat(3 * 1024 * 1024) },
        },
      ]),
      { headers: { 'content-type': 'application/json' } }
    );
    const paddedAgain = new Response(
      JSON.stringify([
        {
          eventID: EVENT_ID,
          title: 'boom',
          context: { pad: 'x'.repeat(3 * 1024 * 1024) },
        },
      ]),
      { headers: { 'content-type': 'application/json' } }
    );
    const proxy = await setup(
      stubFetch(Response.json(ISSUE), padded, Response.json(ISSUE), paddedAgain)
    );
    const full = await proxy.post(PATHS.sentryIssuesEvents, { issueId: '32', full: true });
    expect(full.status).toBe(200);
    expect(full.body).toMatchObject({
      status: 'ok',
      events: [{ eventID: EVENT_ID, title: 'boom' }],
    });
    expect(full.text.length).toBeLessThan(1024 * 1024);
    const plain = await proxy.post(PATHS.sentryIssuesEvents, { issueId: '32' });
    expect(plain.status).not.toBe(200);
    expect(plain.body).toEqual({ status: 'response_too_large' });
  });

  it('preserves hyphenated SemVer prereleases in release fields and release tags while scrubbing email-shaped releases', async () => {
    const versions = ['web@2.0.0-beta.rc-canary', 'web@2.0.0-beta.rc-'];
    const proxy = await setup(
      stubFetch(
        ...versions.map(version =>
          Response.json({
            version,
            projects: [{ slug: 'kilocode-web' }],
            dateCreated: '2026-12-12T00:00:00Z',
          })
        ),
        Response.json({
          version: 'person@1.2.3-beta.example.com',
          projects: [{ slug: 'kilocode-web' }],
          dateCreated: '2026-12-12T00:00:00Z',
        }),
        Response.json(ISSUE),
        Response.json([
          {
            eventID: EVENT_ID,
            title: 'seen person@1.2.3-beta.example.com123',
            tags: [{ key: 'release', value: 'web@2.0.0-beta.rc-canary' }],
          },
        ])
      )
    );
    for (const version of versions) {
      const found = await proxy.post(PATHS.sentryReleasesGet, { version });
      expect(found.status).toBe(200);
      expect(found.body).toMatchObject({ status: 'ok', release: { version } });
    }
    const emailRelease = await proxy.post(PATHS.sentryReleasesGet, {
      version: 'person@1.2.3-beta.example.com',
    });
    expect(emailRelease.status).toBe(200);
    expect(emailRelease.body).toMatchObject({ status: 'ok', release: { version: '[email]' } });
    const events = await proxy.post(PATHS.sentryIssuesEvents, { issueId: '32' });
    expect(events.status).toBe(200);
    expect(events.body).toMatchObject({
      status: 'ok',
      events: [
        {
          eventID: EVENT_ID,
          title: 'seen [email]123',
          release: 'web@2.0.0-beta.rc-canary',
        },
      ],
    });
  });

  it('keeps redaction byte-identical across header, quoted-secret, email, IP, and JWT fixtures', () => {
    const jwt = `eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.${'c'.repeat(20)}`;
    const message = [
      'Cookie: session=opaque-value; path=/',
      `Authorization: Bearer ${jwt}`,
      'x-api-key=opaque-value',
      '{"token":"opaque-value","status":"failed"}',
      `contact reader@example.test from 10.1.2.3 jwt ${jwt}`,
    ].join('\n');
    expect(Event.parse({ eventID: EVENT_ID, message }).message).toBe(
      [
        '[secret]',
        'Authorization: [secret]',
        '[secret]',
        '{"[redacted-header]":"[secret]","status":"failed"}',
        'contact [email] from [ip] jwt [secret]',
      ].join('\n')
    );
    expect(
      Event.parse({ eventID: EVENT_ID, title: JSON.stringify({ password: 'opaque-value' }) }).title
    ).toBe('{"[redacted-header]":"[secret]"}');
    // Release versions take the credential+email path; semver shapes stay intact.
    expect(Event.parse({ eventID: EVENT_ID, release: 'web@2.0.0-beta.rc-canary' }).release).toBe(
      'web@2.0.0-beta.rc-canary'
    );
    expect(
      Event.parse({ eventID: EVENT_ID, release: 'person@1.2.3-beta.example.com' }).release
    ).toBe('[email]');
    // Repeated short strings project identically through the response memo.
    const repeated = 'failed at 10.1.2.3 for reader@example.test';
    expect(Event.parse({ eventID: EVENT_ID, title: repeated }).title).toBe(
      'failed at [ip] for [email]'
    );
    expect(Event.parse({ eventID: EVENT_ID, title: repeated }).title).toBe(
      'failed at [ip] for [email]'
    );
  });

  it('redacts whole cookie objects, suffixed/escaped secret keys, and placeholder-prefixed tails', () => {
    expect(
      Event.parse({
        eventID: EVENT_ID,
        message: '{"cookie":{"session":"abc123","theme":"dark"},"ok":1}',
      }).message
    ).toBe('{"[redacted-header]":"[secret]","ok":1}');
    expect(
      Event.parse({
        eventID: EVENT_ID,
        message: 'auth_token_value=[secret]tail-value; theme=dark',
      }).message
    ).not.toContain('tail-value');
    expect(
      Event.parse({
        eventID: EVENT_ID,
        message: '\\"api_token\\":\\"hunter2-seek\\"',
      }).message
    ).not.toContain('hunter2-seek');
    expect(
      Event.parse({ eventID: EVENT_ID, message: 'token: [secret]tail-value' }).message
    ).not.toContain('tail-value');
  });

  it('preserves standalone placeholders and redacts tails glued after closing brackets', () => {
    for (const intact of [
      'token: [secret]',
      'token: [secret], next',
      'token: [secret]; next',
      '{token:[secret]}',
      '[[token: [secret]]]',
    ]) {
      expect(projectText(intact), intact).toBe(intact);
    }
    const syntheticKey = ['s', 'k', '-'].join('') + 'a'.repeat(20);
    for (const raw of [
      'token: [secret]]tail',
      'token: [secret]]]tail',
      'token: [secret]+tail',
      '"token":[secret]]]tail',
      '"token":[secret]+tail',
      'api_key=[secret]]]tail',
      'Authorization: Bearer [secret]]tail',
      `token: ${syntheticKey}]]]tail`,
      `token: ${']'.repeat(5000)}tail`,
      'token: [prefix]mid]secret-tail',
      'token: [part1]]part2',
      'token: [prefix]mid]secret-tail, next: ok',
    ]) {
      const scrubbed = projectText(raw);
      expect(scrubbed, raw).not.toContain('tail');
      expect(scrubbed, raw).not.toContain('aaa');
      expect(scrubbed, raw).not.toContain('prefix');
      expect(scrubbed, raw).not.toContain('mid');
      expect(scrubbed, raw).not.toContain('part');
    }
    expect(projectText('token: [secret]]]tail, next: ok')).toBe(
      '[redacted-header]=[secret], next: ok'
    );
    expect(projectText('token: [prefix]mid]secret-tail, next: ok')).toBe(
      '[redacted-header]=[secret], next: ok'
    );
  });

  it('redacts multi-word unquoted credentials completely in event text and release versions', () => {
    for (const [raw, leakedWords] of [
      ['password: correct horse battery staple', ['correct', 'horse', 'battery', 'staple']],
      ['token: alpha beta gamma, status: ok', ['alpha', 'beta', 'gamma']],
      ['api_key=part1 part2 part3; theme=dark', ['part1', 'part2', 'part3']],
      ['secret: first second\nnext line', ['first', 'second']],
      ['token: [secret] leaked-suffix', ['leaked-suffix']],
      ['token: [secret]+leaked-suffix', ['leaked-suffix']],
      ['token: Bearer tok1 tok2 tok3', ['tok1', 'tok2', 'tok3']],
      ['\\"password\\":\\"word1 \\\\\\"word2\\\\\\" word3\\"', ['word1', 'word2', 'word3']],
    ] as const) {
      const scrubbed = Event.parse({ eventID: EVENT_ID, message: raw }).message ?? '';
      for (const word of leakedWords) {
        expect(scrubbed, `${raw} leaked ${word}`).not.toContain(word);
      }
    }
    expect(
      Event.parse({ eventID: EVENT_ID, message: 'token: alpha beta, status: ok' }).message
    ).toContain(', status: ok');
    expect(
      Event.parse({ eventID: EVENT_ID, message: 'secret: first second\nnext line' }).message
    ).toContain('\nnext line');
    expect(
      Event.parse({ eventID: EVENT_ID, message: 'api_key=part1 part2; theme=dark' }).message
    ).toContain('; theme=dark');

    const releaseProjection = createSentryProjections().Release;
    const releaseWithPassphrase = releaseProjection.parse({
      version: 'app@1.0 password: alpha beta gamma',
      projects: [{ slug: 'kilocode-web' }],
    }).version;
    expect(releaseWithPassphrase).not.toContain('alpha');
    expect(releaseWithPassphrase).not.toContain('beta');
    expect(releaseWithPassphrase).not.toContain('gamma');

    const eventRelease = Event.parse({
      eventID: EVENT_ID,
      release: 'app@1.0 token=first second third',
    }).release;
    expect(eventRelease).not.toContain('first');
    expect(eventRelease).not.toContain('second');
    expect(eventRelease).not.toContain('third');
  });

  it('keeps quote parity after a truncated double-escaped bare secret value', () => {
    const deq = '\\'.repeat(3) + '"';
    const message =
      `api_key=${deq}bad" note=${deq}bad token:${deq} ` +
      `session=${deq}opaque-session-value${deq}`;
    const scrubbed = projectText(message);
    expect(scrubbed).not.toContain('opaque-session-value');
    expect(scrubbed).toContain(`[redacted-header]=[secret]" note=${deq}bad token:`);
    const eventMessage = Event.parse({ eventID: EVENT_ID, message }).message ?? '';
    expect(eventMessage).not.toContain('opaque-session-value');
    expect(eventMessage).toBe(scrubbed);
  });

  it('does not let a bare key ending an innocent string leak a following credential field', () => {
    const cases = [
      ['{"error":"invalid token:","password":"hunter2"}', 'hunter2'],
      ['{"error":"missing api_key=","token":"my-secret-token"}', 'my-secret-token'],
      ['{"note":"{\\"msg\\":\\"bad token:\\",\\"password\\":\\"hunter2\\"}"}', 'hunter2'],
      ['note="bad token:" password="hunter2"', 'hunter2'],
      ['note="missing api_key=" password="hunter2"', 'hunter2'],
    ] as const;
    for (const [raw, secret] of cases) {
      const scrubbed = Event.parse({ eventID: EVENT_ID, message: raw }).message ?? '';
      expect(scrubbed, `${raw} leaked ${secret}`).not.toContain(secret);
    }
    for (const [raw, secret] of [
      ['password=";s3cr3t!"', 's3cr3t'],
      ['password: ",s3cr3t"', 's3cr3t'],
      ['api_key=")live-key"', 'live-key'],
      ['secret: "\nmy-secret"', 'my-secret'],
      ['note="bad token:" password=";s3cr3t!"', 's3cr3t'],
      ['secret: "\nmy-secret" password: ";s3cr3t!"', 's3cr3t'],
      ['msg="token: foo", note="bad token:" password="hunter2"', 'hunter2'],
      ["msg='token: foo', note='bad token:' password='hunter2'", 'hunter2'],
      ['msg="bad api_key=foo", note="missing api_key=" password="hunter2"', 'hunter2'],
      ['{"error":"invalid \\"token\\":","password":"hunter2"}', 'hunter2'],
      ['{"error":"invalid \'token\':","password":"hunter2"}', 'hunter2'],
      ['{"error":"invalid \\\\\\"token\\\\\\":","password":"hunter2"}', 'hunter2'],
      ['{"note":"{\\"error\\":\\"invalid \'token\':\\",\\"password\\":\\"hunter2\\"}"}', 'hunter2'],
      ['{\\"error\\":\\"bad password=\\\\\\"hunter2\\\\\\"\\"}', 'hunter2'],
      ['passphrase=correct horse battery staple', 'staple'],
      ["Can't auth: password: ';s3cr3t!'", 's3cr3t'],
      ["Can't sign in: password=';s3cr3t!'", 's3cr3t'],
      ['token: \\"a,b\\"', 'a,b'],
      ['Authorization: "Bearer abc,def"', 'abc,def'],
      ['Authorization: Bearer "abc,def"', 'abc,def'],
      ['Authorization: Bearer\nmy-secret-token', 'my-secret-token'],
      ['\\\\\\"password\\\\\\":\\\\\\"hunter2\\\\\\"', 'hunter2'],
      ["\\'password\\':\\'hunter2\\'", 'hunter2'],
      ['password:\nvalue', 'value'],
      ['password\n: value', 'value'],
      ["users' password: ';s3cr3t!'", 's3cr3t'],
      ['He said "unterminated password: " hunter2"', 'hunter2'],
      ['He said "unterminated password: ";s3cr3t!"', 's3cr3t'],
    ] as const) {
      const scrubbed = Event.parse({ eventID: EVENT_ID, message: raw }).message ?? '';
      expect(scrubbed, `${raw} leaked ${secret}`).not.toContain(secret);
    }
  });

  it('drops disallowed and malformed tags without projecting their values, and leaves absent entries undefined', () => {
    const parsed = Event.parse({
      eventID: EVENT_ID,
      tags: [
        { key: 'environment', value: 'development' },
        { key: 'release', value: 'web@2.0.0-beta.rc-canary' },
        { key: 'user.email', value: 'private-fixture' },
        { key: 'level', value: 42 },
        null,
        'junk',
        { key: 'transaction', value: 'failed at 10.1.2.3 for reader@example.test' },
      ],
    });
    expect(parsed.tags).toEqual([
      { key: 'environment', value: 'development' },
      { key: 'release', value: 'web@2.0.0-beta.rc-canary' },
      { key: 'transaction', value: 'failed at [ip] for [email]' },
      // `release` and `environment` also surface as top-level fields.
    ]);
    expect(parsed).toMatchObject({
      release: 'web@2.0.0-beta.rc-canary',
      environment: 'development',
    });
    expect(JSON.stringify(parsed)).not.toContain('private-fixture');

    const eventProjection = createSentryProjections().Event;
    const bare = eventProjection.parse({ eventID: EVENT_ID });
    expect(bare).toMatchObject({ eventID: EVENT_ID });
    expect(bare.tags).toBeUndefined();
    expect(bare.message).toBeUndefined();
    expect(bare.exception).toBeUndefined();
    expect(bare.breadcrumbs).toBeUndefined();
    expect(bare.stacktrace).toBeUndefined();
    expect(bare.threads).toBeUndefined();

    const requestOnly = eventProjection.parse({
      eventID: EVENT_ID,
      entries: [{ type: 'request', data: { cookies: 'private-fixture' } }],
    });
    expect(requestOnly.exception).toBeUndefined();
    expect(requestOnly.breadcrumbs).toBeUndefined();
    expect(requestOnly.stacktrace).toBeUndefined();
    expect(requestOnly.threads).toBeUndefined();
    expect(JSON.stringify(requestOnly)).not.toContain('private-fixture');

    // Release redaction must run the conditional second credential pass even when SECRET_HINT
    // does not match (e.g. `code` or a Bearer token glued immediately after a DSN).
    const releaseProjection = createSentryProjections().Release;
    expect(
      releaseProjection.parse({ version: 'v?code="abc"tail', projects: [{ slug: 'kilocode-web' }] })
        .version
    ).toBe('v?code=[secret]');
    expect(
      releaseProjection.parse({
        version: 'https://deadbeef@o1.ingest.sentry.io/12345Bearer myval',
        projects: [{ slug: 'kilocode-web' }],
      }).version
    ).toBe('[secret]Bearer [secret]');
    // A release scoped only to a non-allowlisted project (or with missing scope) projects as
    // out of scope; the route answers `not_found` for it instead of `unavailable`.
    expect(releaseProjection.parse({ version: 'v1', projects: [{ slug: 'other' }] }).inScope).toBe(
      false
    );
    expect(releaseProjection.parse({ version: 'v1' }).inScope).toBe(false);
    expect(
      releaseProjection.parse({
        version: 'v1',
        lastCommit: { id: 'abc123' },
        projects: [{ slug: 'kilocode-web' }, { slug: 'other' }],
      }).lastCommit
    ).toBeUndefined();
  });

  it('derives every projected Sentry field from the shared response contracts', () => {
    const contractKeys = (schema: { shape: object }) => Object.keys(schema.shape).sort();
    const withUndefinedKeys = (
      schema: { shape: object },
      required: Record<string, unknown> = {}
    ) => ({
      ...Object.fromEntries(Object.keys(schema.shape).map(key => [key, undefined])),
      ...required,
    });
    const projections = createSentryProjections();

    const project = projections.Project.parse(
      withUndefinedKeys(SentryProjectProjectionSchema, {
        id: '5',
        slug: 'kilocode-web',
        extra: 'drop-me',
      })
    );
    expect(Object.keys(project).sort()).toEqual(contractKeys(SentryProjectProjectionSchema));

    const issueShape = SentryIssueProjectionSchema.shape;
    const issueProjectShape = issueShape.project.unwrap();
    const issueMetadataShape = issueShape.metadata.unwrap();
    const issue = projections.Issue.parse(
      withUndefinedKeys(SentryIssueProjectionSchema, {
        id: '32',
        shortId: 'WEB-1',
        project: withUndefinedKeys(issueProjectShape, {
          id: '5',
          slug: 'kilocode-web',
        }),
        metadata: withUndefinedKeys(issueMetadataShape),
        extra: 'drop-me',
      })
    );
    expect(Object.keys(issue).sort()).toEqual(contractKeys(SentryIssueProjectionSchema));
    expect(Object.keys(issue.project!).sort()).toEqual(contractKeys(issueProjectShape));
    expect(Object.keys(issue.metadata!).sort()).toEqual(contractKeys(issueMetadataShape));

    const releaseShape = SentryReleaseProjectionSchema.shape;
    const releaseCommitShape = releaseShape.lastCommit.unwrap().unwrap();
    const release = projections.Release.parse({
      ...withUndefinedKeys(SentryReleaseProjectionSchema, {
        version: 'v1',
        lastCommit: withUndefinedKeys(releaseCommitShape, { id: 'abc123' }),
        extra: 'drop-me',
      }),
      projects: [{ slug: 'kilocode-web' }],
    });
    expect(Object.keys(release).sort()).toEqual(
      [...contractKeys(SentryReleaseProjectionSchema), 'inScope'].sort()
    );
    expect(Object.keys(release.lastCommit!).sort()).toEqual(contractKeys(releaseCommitShape));

    const eventShape = SentryEventProjectionSchema.shape;
    const stacktraceShape = eventShape.stacktrace.unwrap();
    const frameShape = stacktraceShape.shape.frames.element;
    const event = projections.Event.parse(
      withUndefinedKeys(SentryEventProjectionSchema, {
        eventID: EVENT_ID,
        entries: [
          {
            type: 'stacktrace',
            data: withUndefinedKeys(stacktraceShape, {
              frames: [withUndefinedKeys(frameShape, { filename: 'a.ts' })],
            }),
          },
        ],
        extra: 'drop-me',
      })
    );
    expect(Object.keys(event).sort()).toEqual(contractKeys(SentryEventProjectionSchema));
    expect(Object.keys(event.stacktrace!.frames[0]!).sort()).toEqual(contractKeys(frameShape));
  });

  it('stops array projection at the 2 MiB envelope without projecting later elements', async () => {
    const largeTitle = 'x'.repeat(512 * 1024);
    const valid = () => ({ eventID: EVENT_ID, title: largeTitle });
    // The trailing element would fail projection (no eventID) if it were ever reached; the
    // envelope crosses 2 MiB on the large events, so the answer must be the size refusal.
    const fetchUpstream = stubFetch(
      Response.json(ISSUE),
      Response.json([valid(), valid(), valid(), valid(), valid(), {}], {
        headers: { 'content-type': 'application/json' },
      })
    );
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.sentryIssuesEvents, { issueId: '32', full: true });
    expect(result.status).toBe(502);
    expect(result.body).toEqual({ status: 'response_too_large' });
  });
});
