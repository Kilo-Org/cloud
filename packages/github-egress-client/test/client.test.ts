import {
  STS_GITHUB_EGRESS_GIT_AUDIENCE,
  STS_GITHUB_EGRESS_REST_AUDIENCE,
  type ServiceTokenRequest,
  type ServiceTokens,
  type ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import { describe, expect, it, vi } from 'vitest';
import {
  GITHUB_EGRESS_AUDIENCES,
  GITHUB_EGRESS_AUTHORIZATION_HEADER,
  GITHUB_EGRESS_CALLER_PATTERN,
  GITHUB_EGRESS_CLIENT_FAILED_EVENT,
  GITHUB_EGRESS_CONNECT_TIMEOUT_MS,
  GITHUB_EGRESS_DEFAULT_UPSTREAM_TIMEOUT_MS,
  GITHUB_EGRESS_DENIED_EVENT,
  GITHUB_EGRESS_GIT_AUDIENCE,
  GITHUB_EGRESS_HOSTS,
  GITHUB_EGRESS_MAX_UPSTREAM_TIMEOUT_MS,
  GITHUB_EGRESS_ORGANIZATION_HEADER,
  GITHUB_EGRESS_REASONS,
  GITHUB_EGRESS_REFUSAL_HEADER,
  GITHUB_EGRESS_REQUEST_EVENT,
  GITHUB_EGRESS_REQUEST_ID_HEADER,
  GITHUB_EGRESS_REQUEST_TRANSIT_HEADROOM_MS,
  GITHUB_EGRESS_RESPONSE_TRANSIT_HEADROOM_MS,
  GITHUB_EGRESS_REST_AUDIENCE,
  GITHUB_EGRESS_SERVICE_DEADLINE_MS,
  GITHUB_EGRESS_TIMEOUT_MS,
  GITHUB_EGRESS_UUID_PATTERN,
  githubEgressAudience,
  isGitHubEgressReason,
  type GitHubEgressLogLine,
} from '../src/contract';
import {
  createGitHubEgressFetch,
  type GitHubEgressClientOptions,
  type GitHubEgressFetch,
  type GitHubEgressTransport,
} from '../src/client';
import { GitHubEgressError } from '../src/errors';

const EGRESS_ORIGIN = 'https://egress.example.com';
const CALLER = 'git-token-service';
const ORGANIZATION_ID = '11111111-2222-3333-4444-555555555555';
const REQUEST_ID = 'egress-request-1';
const STS_TOKEN = 'sts-example-service-token';
const GITHUB_AUTHORIZATION = 'Bearer ghs_example_installation_token';
const REST_PATH = 'https://api.github.com/repos/o/r/issues?state=open&per_page=50';
const GIT_PATH = 'https://github.com/o/r.git/info/refs?service=git-upload-pack';

type TransportCall = { input: Request; init: RequestInit };
type FakeServiceTokens = ServiceTokens & { requests: ServiceTokenRequest[] };

function fakeServiceTokens(token: string | Error = STS_TOKEN): FakeServiceTokens {
  const requests: ServiceTokenRequest[] = [];
  return {
    requests,
    async get(request) {
      requests.push(request);
      if (token instanceof Error) throw token;
      return token;
    },
  };
}

function baseOptions(): GitHubEgressClientOptions {
  return {
    egressOrigin: EGRESS_ORIGIN,
    caller: CALLER,
    organizationId: ORGANIZATION_ID,
    serviceTokens: fakeServiceTokens(),
    log: () => undefined,
  };
}

type Setup = {
  client: GitHubEgressFetch;
  calls: TransportCall[];
  lines: GitHubEgressLogLine[];
  serviceTokens: FakeServiceTokens;
};

function setup(
  respond: (input: Request, init: RequestInit) => Response | Promise<Response>,
  overrides: Partial<GitHubEgressClientOptions> = {}
): Setup {
  const lines: GitHubEgressLogLine[] = [];
  const calls: TransportCall[] = [];
  const transport: GitHubEgressTransport = async (input, init) => {
    calls.push({ input, init });
    return await respond(input, init);
  };
  const serviceTokens = fakeServiceTokens();
  let clock = 0;
  const client = createGitHubEgressFetch({
    egressOrigin: EGRESS_ORIGIN,
    caller: CALLER,
    organizationId: ORGANIZATION_ID,
    serviceTokens,
    log: line => lines.push(line),
    fetch: transport,
    requestId: () => REQUEST_ID,
    now: () => (clock += 10),
    ...overrides,
  });
  return { client, calls, lines, serviceTokens };
}

/** A response the egress service answered, forwarded from GitHub or produced by itself. */
function egressResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response('{}', {
    status,
    headers: { [GITHUB_EGRESS_REQUEST_ID_HEADER]: REQUEST_ID, ...headers },
  });
}

function refusal(reason: string): Response {
  return egressResponse(403, { [GITHUB_EGRESS_REFUSAL_HEADER]: reason });
}

describe('request rewrite', () => {
  it('sends a REST request to <caller>/<github-host>/<path>', async () => {
    const { client, calls } = setup(() => egressResponse(200));

    await client(REST_PATH, { headers: { authorization: GITHUB_AUTHORIZATION } });

    expect(calls).toHaveLength(1);
    expect(calls[0].input.url).toBe(
      `${EGRESS_ORIGIN}/${CALLER}/api.github.com/repos/o/r/issues?state=open&per_page=50`
    );
  });

  it('sends a git request to the git host segment', async () => {
    const { client, calls } = setup(() => egressResponse(200));

    await client(GIT_PATH);

    expect(calls[0].input.url).toBe(
      `${EGRESS_ORIGIN}/${CALLER}/github.com/o/r.git/info/refs?service=git-upload-pack`
    );
  });

  it('keeps the GitHub authorization header exactly as the caller sent it', async () => {
    const { client, calls } = setup(() => egressResponse(200));

    await client(REST_PATH, { headers: { authorization: GITHUB_AUTHORIZATION } });

    expect(calls[0].input.headers.get('authorization')).toBe(GITHUB_AUTHORIZATION);
  });

  it('sets the STS token, the organization and the request id', async () => {
    const { client, calls } = setup(() => egressResponse(200));

    await client(REST_PATH, { headers: { authorization: GITHUB_AUTHORIZATION } });

    const headers = calls[0].input.headers;
    expect(headers.get(GITHUB_EGRESS_AUTHORIZATION_HEADER)).toBe(`Bearer ${STS_TOKEN}`);
    expect(headers.get(GITHUB_EGRESS_ORGANIZATION_HEADER)).toBe(ORGANIZATION_ID);
    expect(headers.get(GITHUB_EGRESS_REQUEST_ID_HEADER)).toBe(REQUEST_ID);
  });

  it('overwrites every egress header the caller supplied', async () => {
    const { client, calls } = setup(() => egressResponse(200));

    await client(REST_PATH, {
      headers: {
        authorization: GITHUB_AUTHORIZATION,
        [GITHUB_EGRESS_AUTHORIZATION_HEADER]: 'Bearer caller-supplied',
        [GITHUB_EGRESS_ORGANIZATION_HEADER]: '99999999-9999-9999-9999-999999999999',
        [GITHUB_EGRESS_REQUEST_ID_HEADER]: 'caller-supplied-request-id',
      },
    });

    const headers = calls[0].input.headers;
    expect(headers.get('authorization')).toBe(GITHUB_AUTHORIZATION);
    expect(headers.get(GITHUB_EGRESS_AUTHORIZATION_HEADER)).toBe(`Bearer ${STS_TOKEN}`);
    expect(headers.get(GITHUB_EGRESS_ORGANIZATION_HEADER)).toBe(ORGANIZATION_ID);
    expect(headers.get(GITHUB_EGRESS_REQUEST_ID_HEADER)).toBe(REQUEST_ID);
  });

  it('sends a POST body unchanged', async () => {
    const body = '{"query":"{ viewer { login } }"}';
    const { client, calls } = setup(() => egressResponse(200));

    await client('https://api.github.com/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: GITHUB_AUTHORIZATION },
      body,
    });

    expect(calls[0].input.method).toBe('POST');
    expect(calls[0].input.headers.get('content-type')).toBe('application/json');
    expect(await calls[0].input.text()).toBe(body);
  });
});

describe('audience mapping', () => {
  it('derives the egress audiences from the canonical STS service names', () => {
    expect(GITHUB_EGRESS_REST_AUDIENCE).toBe(STS_GITHUB_EGRESS_REST_AUDIENCE);
    expect(GITHUB_EGRESS_GIT_AUDIENCE).toBe(STS_GITHUB_EGRESS_GIT_AUDIENCE);
    expect(GITHUB_EGRESS_AUDIENCES).toEqual([
      GITHUB_EGRESS_REST_AUDIENCE,
      GITHUB_EGRESS_GIT_AUDIENCE,
    ]);
  });

  it('maps api.github.com to the REST audience and github.com to the git audience', () => {
    expect(GITHUB_EGRESS_HOSTS).toEqual(['api.github.com', 'github.com']);
    expect(githubEgressAudience('api.github.com')).toBe('github-egress-rest');
    expect(githubEgressAudience('github.com')).toBe('github-egress-git');
    expect(githubEgressAudience('gist.github.com')).toBeNull();
    expect(githubEgressAudience('example.com')).toBeNull();
  });

  it('maps every allowed host to a known audience and rejects prototype keys', () => {
    for (const host of GITHUB_EGRESS_HOSTS) {
      expect(GITHUB_EGRESS_AUDIENCES).toContain(githubEgressAudience(host));
    }
    for (const key of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      expect(githubEgressAudience(key)).toBeNull();
    }
  });

  it('mints one token per host with the caller in its scope', async () => {
    const { client, serviceTokens } = setup(() => egressResponse(200));

    await client(REST_PATH);
    await client(GIT_PATH);

    expect(serviceTokens.requests).toEqual([
      { audience: 'github-egress-rest', scope: 'github-egress-rest:git-token-service' },
      { audience: 'github-egress-git', scope: 'github-egress-git:git-token-service' },
    ]);
  });

  it('passes waitUntil to the service-token client', async () => {
    const contexts: Array<ServiceTokensExecutionContext | undefined> = [];
    const waitUntil = vi.fn();
    const serviceTokens: ServiceTokens = {
      async get(_request, ctx) {
        contexts.push(ctx);
        return STS_TOKEN;
      },
    };
    const { client } = setup(() => egressResponse(200), { serviceTokens, waitUntil });

    await client(REST_PATH);

    expect(contexts).toEqual([{ waitUntil }]);
  });

  it.each([
    'https://example.com/repos/o/r',
    'http://api.github.com/repos/o/r',
    'https://api.github.com:8443/repos/o/r',
  ])('refuses %s without minting a token or calling the egress', async url => {
    const { client, calls, lines, serviceTokens } = setup(() => egressResponse(200));

    await expect(client(url)).rejects.toMatchObject({
      name: 'GitHubEgressError',
      reason: 'egress_host_denied',
      status: null,
      requestId: REQUEST_ID,
      caller: CALLER,
    });
    expect(serviceTokens.requests).toEqual([]);
    expect(calls).toEqual([]);
    expect(lines).toEqual([
      {
        event: GITHUB_EGRESS_DENIED_EVENT,
        egress_request_id: REQUEST_ID,
        caller: CALLER,
        host: new URL(url).hostname,
        method: 'GET',
        status: null,
        reason: 'egress_host_denied',
        duration_ms: 10,
      },
    ]);
  });
});

describe('token acquisition', () => {
  it('throws the caller reason before reading a token when the signal is already aborted', async () => {
    const controller = new AbortController();
    const reason = new Error('already cancelled');
    controller.abort(reason);
    const { client, calls, lines, serviceTokens } = setup(() => egressResponse(200));

    await expect(client(REST_PATH, { signal: controller.signal })).rejects.toBe(reason);

    expect(serviceTokens.requests).toEqual([]);
    expect(calls).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('ends the caller wait on abort without cancelling the shared token read', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled during token');
    const tokenRead = Promise.withResolvers<string>();
    const serviceTokens: ServiceTokens = { get: vi.fn(() => tokenRead.promise) };
    const { client, calls, lines } = setup(() => egressResponse(200), { serviceTokens });

    const pending = client(REST_PATH, { signal: controller.signal });
    const assertion = expect(pending).rejects.toBe(reason);
    controller.abort(reason);
    await assertion;

    expect(serviceTokens.get).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
    expect(lines).toEqual([]);

    // The shared read still settles for the next caller; the cancelled caller is unaffected.
    tokenRead.resolve(STS_TOKEN);
    await tokenRead.promise;
  });

  it('registers the pending token read with waitUntil before returning the abort reason', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled during token');
    const tokenRead = Promise.withResolvers<string>();
    const serviceTokens: ServiceTokens = { get: vi.fn(() => tokenRead.promise) };
    const waitUntil = vi.fn();
    const { client } = setup(() => egressResponse(200), { serviceTokens, waitUntil });

    const pending = client(REST_PATH, { signal: controller.signal });
    const assertion = expect(pending).rejects.toBe(reason);
    controller.abort(reason);
    await assertion;

    expect(waitUntil).toHaveBeenCalledTimes(1);
    tokenRead.resolve(STS_TOKEN);
    await waitUntil.mock.calls[0][0];
  });

  it('logs one token failure when the shared read rejects after the caller aborted', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled during token');
    const tokenRead = Promise.withResolvers<string>();
    const serviceTokens: ServiceTokens = { get: vi.fn(() => tokenRead.promise) };
    const waitUntil = vi.fn();
    const { client, lines } = setup(() => egressResponse(200), { serviceTokens, waitUntil });

    const pending = client(REST_PATH, { signal: controller.signal });
    const assertion = expect(pending).rejects.toBe(reason);
    controller.abort(reason);
    await assertion;

    tokenRead.reject(new Error('STS is unavailable'));
    await waitUntil.mock.calls[0][0];

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      event: GITHUB_EGRESS_CLIENT_FAILED_EVENT,
      code: 'egress_token_unavailable',
      caller: CALLER,
      host: 'api.github.com',
      method: 'GET',
      egress_request_id: REQUEST_ID,
    });
    expect(JSON.stringify(lines)).not.toContain('STS is unavailable');
  });

  it('keeps a null abort reason instead of the fallback', async () => {
    const controller = new AbortController();
    const { client } = setup(() => egressResponse(200));

    const pending = client(REST_PATH, { signal: controller.signal });
    const caught = pending.catch((error: unknown) => error);
    controller.abort(null);

    await expect(caught).resolves.toBeNull();
  });
});

describe('refusals', () => {
  it.each(GITHUB_EGRESS_REASONS)('maps the egress refusal %s to that reason', async reason => {
    const { client, lines } = setup(() => refusal(reason));

    const error = await client(REST_PATH).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(GitHubEgressError);
    expect(error).toMatchObject({
      name: 'GitHubEgressError',
      reason,
      status: 403,
      requestId: REQUEST_ID,
      caller: CALLER,
      host: 'api.github.com',
    });
    expect(lines.map(line => line.event)).toEqual([
      GITHUB_EGRESS_REQUEST_EVENT,
      GITHUB_EGRESS_DENIED_EVENT,
    ]);
    expect(lines[1]).toMatchObject({ reason, status: 403, duration_ms: 10 });
  });

  it('maps an unknown refusal value to egress_unavailable, never to the raw value', async () => {
    const { client, lines } = setup(() => refusal('something_new'));

    await expect(client(REST_PATH)).rejects.toMatchObject({
      reason: 'egress_unavailable',
      status: 403,
    });
    expect(lines[1]).toMatchObject({ reason: 'egress_unavailable' });
  });

  it('cancels the refusal body and keeps the refusal when the cancel fails', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const { client } = setup(
      () =>
        new Response(body, {
          status: 403,
          headers: { [GITHUB_EGRESS_REFUSAL_HEADER]: 'egress_org_mismatch' },
        })
    );

    await expect(client(REST_PATH)).rejects.toMatchObject({
      reason: 'egress_org_mismatch',
    });
    expect(cancelled).toBe(true);

    const failingBody = new ReadableStream<Uint8Array>({
      cancel() {
        throw new Error('cancel failed');
      },
    });
    const { client: second } = setup(
      () =>
        new Response(failingBody, {
          status: 403,
          headers: { [GITHUB_EGRESS_REFUSAL_HEADER]: 'egress_org_mismatch' },
        })
    );

    const error = await second(REST_PATH).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubEgressError);
    expect(error).toMatchObject({ reason: 'egress_org_mismatch' });
  });

  it('throws the refusal without waiting for a body cancel that never settles', async () => {
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        return new Promise<void>(() => undefined);
      },
    });
    const { client } = setup(
      () =>
        new Response(body, {
          status: 403,
          headers: { [GITHUB_EGRESS_REFUSAL_HEADER]: 'egress_org_mismatch' },
        })
    );

    const error = await client(REST_PATH).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GitHubEgressError);
    expect(error).toMatchObject({ reason: 'egress_org_mismatch', status: 403 });
  });

  it('cancels the body of an unmarked gateway error', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const { client } = setup(() => new Response(body, { status: 504 }));

    await expect(client(REST_PATH)).rejects.toMatchObject({ reason: 'egress_timeout' });
    expect(cancelled).toBe(true);
  });

  it('returns a forwarded GitHub 401 and 403 unchanged', async () => {
    for (const status of [401, 403]) {
      const { client } = setup(() =>
        egressResponse(status, { 'x-github-request-id': 'github-request-1' })
      );

      const response = await client(REST_PATH);

      expect(response.status).toBe(status);
      expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBeNull();
    }
  });

  it.each([502, 503])(
    'maps a load balancer %i without the request id echo to egress_unavailable',
    async status => {
      const { client, lines } = setup(() => new Response('bad gateway', { status }));

      await expect(client(REST_PATH)).rejects.toMatchObject({
        reason: 'egress_unavailable',
        status,
      });
      expect(lines.map(line => line.event)).toEqual([
        GITHUB_EGRESS_REQUEST_EVENT,
        GITHUB_EGRESS_DENIED_EVENT,
      ]);
    }
  );

  it('maps a load balancer 504 without the request id echo to egress_timeout', async () => {
    const { client } = setup(() => new Response('gateway timeout', { status: 504 }));

    await expect(client(REST_PATH)).rejects.toMatchObject({
      reason: 'egress_timeout',
      status: 504,
    });
  });

  it('returns a forwarded GitHub 503 that carries the request id echo', async () => {
    const { client } = setup(() =>
      egressResponse(503, { 'x-github-request-id': 'github-request-1' })
    );

    const response = await client(REST_PATH);

    expect(response.status).toBe(503);
  });

  it('maps a 503 with a different request id echo to egress_unavailable', async () => {
    const { client } = setup(
      () =>
        new Response('bad gateway', {
          status: 503,
          headers: { [GITHUB_EGRESS_REQUEST_ID_HEADER]: 'another-request' },
        })
    );

    await expect(client(REST_PATH)).rejects.toMatchObject({
      reason: 'egress_unavailable',
      status: 503,
    });
  });
});

describe('transport behavior', () => {
  it('does not follow a redirect', async () => {
    const response = new Response(null, {
      status: 302,
      headers: { location: 'https://github.com/moved' },
    });
    const { client, calls } = setup(() => response);

    const returned = await client(REST_PATH);

    expect(returned).toBe(response);
    expect(returned.status).toBe(302);
    expect(returned.headers.get('location')).toBe('https://github.com/moved');
    expect(calls).toHaveLength(1);
    expect(calls[0].init.redirect).toBe('manual');
  });

  it('streams a large response without buffering it', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(66);
    const chunks = 128; // 8 MiB
    let pulls = 0;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulls === chunks) {
            controller.close();
            return;
          }
          pulls += 1;
          controller.enqueue(chunk);
        },
      }),
      { status: 200 }
    );
    const { client } = setup(() => response);

    const returned = await client('https://api.github.com/repos/o/r/tarball/main');

    // The client returns before the body is read: at most the stream's one look-ahead chunk.
    expect(pulls).toBeLessThan(chunks);
    if (returned.body === null) throw new Error('the streamed response has no body');
    const reader = returned.body.getReader();
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
    }
    expect(bytes).toBe(chunk.byteLength * chunks);
    expect(pulls).toBe(chunks);
  });

  it('returns the upstream response and body stream without reading the body first', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.close();
      },
    });
    const response = new Response(stream, { status: 200 });
    if (response.body === null) throw new Error('the streamed response has no body');
    const getReader = vi.spyOn(response.body, 'getReader');
    const { client } = setup(() => response);

    const returned = await client('https://api.github.com/repos/o/r/tarball/main');

    expect(returned).toBe(response);
    expect(returned.body).toBe(stream);
    expect(getReader).not.toHaveBeenCalled();
    expect(await returned.text()).toBe('\u0001\u0002\u0003');
  });

  it('maps a transport failure to egress_unavailable and keeps the cause', async () => {
    const cause = new TypeError('fetch failed');
    const { client, lines } = setup(() => {
      throw cause;
    });

    const error = await client(REST_PATH).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GitHubEgressError);
    expect(error).toMatchObject({ reason: 'egress_unavailable', status: null });
    if (!(error instanceof GitHubEgressError)) throw new Error('expected a GitHubEgressError');
    expect(error.cause).toBe(cause);
    expect(lines).toEqual([
      {
        event: GITHUB_EGRESS_DENIED_EVENT,
        egress_request_id: REQUEST_ID,
        caller: CALLER,
        host: 'api.github.com',
        method: 'GET',
        status: null,
        reason: 'egress_unavailable',
        duration_ms: 10,
      },
    ]);
  });

  it('keeps the service deadline ordered below the client timeout', () => {
    expect(GITHUB_EGRESS_TIMEOUT_MS).toBe(40_000);
    expect(GITHUB_EGRESS_CONNECT_TIMEOUT_MS).toBe(10_000);
    expect(GITHUB_EGRESS_REQUEST_TRANSIT_HEADROOM_MS).toBe(5_000);
    expect(GITHUB_EGRESS_RESPONSE_TRANSIT_HEADROOM_MS).toBe(5_000);
    expect(GITHUB_EGRESS_DEFAULT_UPSTREAM_TIMEOUT_MS).toBe(25_000);
    expect(GITHUB_EGRESS_SERVICE_DEADLINE_MS).toBe(
      GITHUB_EGRESS_TIMEOUT_MS -
        GITHUB_EGRESS_REQUEST_TRANSIT_HEADROOM_MS -
        GITHUB_EGRESS_RESPONSE_TRANSIT_HEADROOM_MS
    );
    expect(GITHUB_EGRESS_DEFAULT_UPSTREAM_TIMEOUT_MS).toBeLessThanOrEqual(
      GITHUB_EGRESS_SERVICE_DEADLINE_MS
    );
    expect(GITHUB_EGRESS_CONNECT_TIMEOUT_MS).toBeLessThanOrEqual(GITHUB_EGRESS_SERVICE_DEADLINE_MS);
    expect(GITHUB_EGRESS_MAX_UPSTREAM_TIMEOUT_MS).toBe(GITHUB_EGRESS_SERVICE_DEADLINE_MS);
  });

  it('maps a timeout before the response headers to egress_timeout', async () => {
    vi.useFakeTimers();
    try {
      const { client, lines } = setup(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError'))
            );
          }),
        { timeoutMs: 25 }
      );

      const pending = client(REST_PATH);
      const assertion = expect(pending).rejects.toMatchObject({
        reason: 'egress_timeout',
        status: null,
      });
      await vi.advanceTimersByTimeAsync(30);
      await assertion;
      expect(lines.map(line => line.event)).toEqual([GITHUB_EGRESS_DENIED_EVENT]);
      expect(lines[0]).toMatchObject({ reason: 'egress_timeout', status: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rethrows a caller abort instead of mapping it to an egress reason', async () => {
    const controller = new AbortController();
    const { client, lines } = setup(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new DOMException('Aborted', 'AbortError'));
          if (init.signal?.aborted === true) abort();
          else init.signal?.addEventListener('abort', abort);
        })
    );

    const pending = client(REST_PATH, { signal: controller.signal });
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await assertion;
    expect(lines).toEqual([]);
  });

  it('rethrows the caller abort reason before the response headers', async () => {
    const controller = new AbortController();
    const reason = new Error('stop before headers');
    const { client, lines } = setup(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new DOMException('Aborted', 'AbortError'));
          if (init.signal?.aborted === true) abort();
          else init.signal?.addEventListener('abort', abort);
        })
    );

    const pending = client(REST_PATH, { signal: controller.signal });
    const assertion = expect(pending).rejects.toBe(reason);
    controller.abort(reason);
    await assertion;
    expect(lines).toEqual([]);
  });

  it('stops a pending body read when the caller aborts, with the caller reason', async () => {
    const controller = new AbortController();
    const reason = new Error('caller stopped reading');
    const { client } = setup(
      (_input, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(bodyController) {
              bodyController.enqueue(new Uint8Array([1, 2, 3]));
              init.signal?.addEventListener('abort', () =>
                bodyController.error(init.signal?.reason)
              );
            },
          }),
          { status: 200 }
        )
    );

    const returned = await client(REST_PATH, { signal: controller.signal });
    if (returned.body === null) throw new Error('the response has no body');
    const reader = returned.body.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1, 2, 3]));
    controller.abort(reason);
    await expect(reader.read()).rejects.toBe(reason);
  });

  it('rethrows the STS failure and logs one sanitized token failure', async () => {
    const stsError = new Error('STS is unavailable');
    const { client, calls, lines } = setup(() => egressResponse(200), {
      serviceTokens: fakeServiceTokens(stsError),
    });

    await expect(client(REST_PATH)).rejects.toBe(stsError);
    expect(calls).toEqual([]);
    expect(lines).toEqual([
      {
        event: GITHUB_EGRESS_CLIENT_FAILED_EVENT,
        code: 'egress_token_unavailable',
        caller: CALLER,
        host: 'api.github.com',
        method: 'GET',
        egress_request_id: REQUEST_ID,
        duration_ms: 10,
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain('STS is unavailable');
  });
});

describe('logs', () => {
  it('writes one request line with the status and no token', async () => {
    const { client, lines } = setup(() => egressResponse(200));

    await client(REST_PATH, { headers: { authorization: GITHUB_AUTHORIZATION } });

    expect(lines).toEqual([
      {
        event: GITHUB_EGRESS_REQUEST_EVENT,
        egress_request_id: REQUEST_ID,
        caller: CALLER,
        host: 'api.github.com',
        method: 'GET',
        status: 200,
        duration_ms: 10,
      },
    ]);
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain(STS_TOKEN);
    expect(serialized).not.toContain('ghs_example_installation_token');
  });

  it('still returns a successful response when the log sink throws', async () => {
    const { client } = setup(() => egressResponse(200), {
      log: () => {
        throw new Error('sink failed');
      },
    });

    const response = await client(REST_PATH);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{}');
  });

  it('still throws the typed refusal when the log sink throws', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const { client } = setup(
      () =>
        new Response(body, {
          status: 403,
          headers: { [GITHUB_EGRESS_REFUSAL_HEADER]: 'egress_org_mismatch' },
        }),
      {
        log: () => {
          throw new Error('sink failed');
        },
      }
    );

    const error = await client(REST_PATH).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GitHubEgressError);
    expect(error).toMatchObject({ reason: 'egress_org_mismatch' });
    expect(cancelled).toBe(true);
  });

  it('still rethrows the STS failure when the log sink throws', async () => {
    const stsError = new Error('STS is unavailable');
    const { client } = setup(() => egressResponse(200), {
      serviceTokens: fakeServiceTokens(stsError),
      log: () => {
        throw new Error('sink failed');
      },
    });

    await expect(client(REST_PATH)).rejects.toBe(stsError);
  });
});

describe('configuration', () => {
  const invalid: ReadonlyArray<readonly [string, Partial<GitHubEgressClientOptions>]> = [
    ['an http origin', { egressOrigin: 'http://egress.example.com' }],
    ['an origin with a path', { egressOrigin: `${EGRESS_ORIGIN}/prefix` }],
    ['a caller with a slash', { caller: 'git-token-service/x' }],
    ['a caller with uppercase letters', { caller: 'GitTokenService' }],
    ['a non-UUID organization', { organizationId: 'org-1' }],
  ];

  it.each(invalid)('rejects %s', (_label, overrides) => {
    expect(() => createGitHubEgressFetch({ ...baseOptions(), ...overrides })).toThrow(TypeError);
  });

  it.each(invalid)('logs one sanitized configuration failure for %s', (_label, overrides) => {
    const lines: GitHubEgressLogLine[] = [];
    const log = (line: GitHubEgressLogLine) => lines.push(line);

    expect(() => createGitHubEgressFetch({ ...baseOptions(), log, ...overrides })).toThrow(
      TypeError
    );
    expect(lines).toEqual([
      {
        event: GITHUB_EGRESS_CLIENT_FAILED_EVENT,
        code: 'egress_invalid_configuration',
        duration_ms: 0,
      },
    ]);
  });

  it('logs one sanitized request failure before the Request constructor error', async () => {
    const { client, lines } = setup(() => egressResponse(200));

    await expect(client('not a url')).rejects.toThrow(TypeError);

    expect(lines).toEqual([
      {
        event: GITHUB_EGRESS_CLIENT_FAILED_EVENT,
        code: 'egress_invalid_request',
        caller: CALLER,
        duration_ms: 0,
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain('not a url');
  });

  it('accepts the documented reason set and rejects anything else', () => {
    for (const reason of GITHUB_EGRESS_REASONS) expect(isGitHubEgressReason(reason)).toBe(true);
    expect(isGitHubEgressReason('egress_other')).toBe(false);
  });

  it('validates caller slugs with the shared pattern', () => {
    expect(GITHUB_EGRESS_CALLER_PATTERN.test('git-token-service')).toBe(true);
    expect(GITHUB_EGRESS_CALLER_PATTERN.test('a')).toBe(true);
    expect(GITHUB_EGRESS_CALLER_PATTERN.test('')).toBe(false);
    expect(GITHUB_EGRESS_CALLER_PATTERN.test('-leading')).toBe(false);
    expect(GITHUB_EGRESS_CALLER_PATTERN.test('GitTokenService')).toBe(false);
    expect(GITHUB_EGRESS_CALLER_PATTERN.test('git-token-service/x')).toBe(false);
  });

  it('validates organization and request UUIDs with the shared pattern', () => {
    expect(GITHUB_EGRESS_UUID_PATTERN.test('00000000-0000-4000-8000-000000000001')).toBe(true);
    expect(
      GITHUB_EGRESS_UUID_PATTERN.test('00000000-0000-4000-8000-000000000001'.toUpperCase())
    ).toBe(true);
    expect(GITHUB_EGRESS_UUID_PATTERN.test('org-1')).toBe(false);
    expect(GITHUB_EGRESS_UUID_PATTERN.test('00000000-0000-4000-8000-00000000000')).toBe(false);
    expect(GITHUB_EGRESS_UUID_PATTERN.test('gggggggg-0000-4000-8000-000000000001')).toBe(false);
  });
});
