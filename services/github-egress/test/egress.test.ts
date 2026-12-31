import { once } from 'node:events';
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import {
  GITHUB_EGRESS_AUTHORIZATION_HEADER,
  GITHUB_EGRESS_DENIED_EVENT,
  GITHUB_EGRESS_GIT_AUDIENCE,
  GITHUB_EGRESS_ORGANIZATION_HEADER,
  GITHUB_EGRESS_REFUSAL_HEADER,
  GITHUB_EGRESS_REQUEST_EVENT,
  GITHUB_EGRESS_REQUEST_ID_HEADER,
  GITHUB_EGRESS_REST_AUDIENCE,
} from '@kilocode/github-egress-client/contract';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createEgress,
  type EgressLogLine,
  type EgressRequest,
  type EgressResponse,
  type EgressVerifier,
} from '../src/egress';
import { createLimits, type LimitConfig } from '../src/limits';
import { createEgressServer } from '../src/server';
import {
  UpstreamError,
  createUpstream,
  type Upstream,
  type UpstreamRequest,
  type UpstreamResponse,
} from '../src/upstream';
import { serviceToken, testIssuer, verifiersFor, type TestIssuer } from './issuer';

const ORG = '11111111-2222-3333-4444-555555555555';
const OTHER_ORG = '66666666-7777-8888-9999-000000000000';
const CALLER = 'git-token-service';
const REQUEST_ID = '9f1c2f6e-3b4a-4c5d-8e7f-0123456789ab';
const GENERATED_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const GITHUB_AUTHORIZATION = 'Bearer ghs_example_installation_token';
const REST_TARGET = `/${CALLER}/api.github.com/repos/o/r/issues?state=open&per_page=50`;

const DEFAULT_LIMITS: LimitConfig = {
  orgPerMinute: 600,
  callerPerMinute: 6000,
  maxInFlightPerCaller: 32,
};

type ForwardCall = { request: UpstreamRequest; responseTooLarge: () => void };

type Setup = {
  egress: (request: EgressRequest) => Promise<EgressResponse>;
  lines: EgressLogLine[];
  calls: ForwardCall[];
  advance: (ms: number) => void;
};

function responseOf(
  body: string | Readable | null,
  init: { status?: number; headers?: Record<string, string> } = {}
): UpstreamResponse {
  return {
    status: init.status ?? 200,
    headers: new Headers(init.headers),
    body: typeof body === 'string' ? Readable.from([Buffer.from(body)]) : body,
  };
}

function setup(
  options: {
    forward?: Upstream;
    limits?: LimitConfig;
    verifiers?: readonly EgressVerifier[];
    requestId?: () => string;
    maxRequestBytes?: number;
    requestDeadlineMs?: number;
  } = {}
): Setup {
  const lines: EgressLogLine[] = [];
  const calls: ForwardCall[] = [];
  let now = 1_700_000_000_000;
  const forward: Upstream =
    options.forward ??
    (async (request, hooks) => {
      calls.push({ request, responseTooLarge: hooks.responseTooLarge });
      return responseOf('{"ok":true}', {
        status: 200,
        headers: {
          'content-type': 'application/json',
          etag: '"abc"',
          'set-cookie': 'session=example',
          location: 'https://evil.example/',
          'x-secret': 'example',
        },
      });
    });
  return {
    egress: createEgress({
      verifiers: options.verifiers ?? verifiersFor(issuer),
      forward,
      limits: options.limits ?? DEFAULT_LIMITS,
      maxRequestBytes: options.maxRequestBytes,
      requestDeadlineMs: options.requestDeadlineMs,
      log: line => lines.push(line),
      waitUntil: () => undefined,
      now: () => now,
      requestId: options.requestId,
    }),
    lines,
    calls,
    advance: ms => {
      now += ms;
    },
  };
}

/** Avoids async STS verification consuming the short real-time deadlines in deadline tests. */
function passThroughVerifiers(caller: string = CALLER): EgressVerifier[] {
  return [
    {
      environment: 'production',
      audience: GITHUB_EGRESS_REST_AUDIENCE,
      verifier: {
        verify: async () => ({
          ok: true,
          credential: 'access_token',
          issuerKind: 'sts',
          claims: {},
          caller: { kind: 'service', workload: caller },
        }),
      } as unknown as EgressVerifier['verifier'],
    },
  ];
}

let issuer: TestIssuer;
let restToken: string;
let gitToken: string;
let webToken: string;

beforeAll(async () => {
  issuer = await testIssuer();
  restToken = await serviceToken(issuer, {
    caller: CALLER,
    audience: GITHUB_EGRESS_REST_AUDIENCE,
  });
  gitToken = await serviceToken(issuer, {
    caller: CALLER,
    audience: GITHUB_EGRESS_GIT_AUDIENCE,
  });
  webToken = await serviceToken(issuer, {
    caller: 'web',
    audience: GITHUB_EGRESS_REST_AUDIENCE,
  });
});

function request(
  overrides: {
    token?: string | null;
    org?: string | null;
    target?: string;
    method?: string;
    body?: Readable | null;
    headers?: Record<string, string>;
  } = {}
): EgressRequest {
  const headers = new Headers();
  if (overrides.token !== null)
    headers.set(GITHUB_EGRESS_AUTHORIZATION_HEADER, `Bearer ${overrides.token ?? restToken}`);
  if (overrides.org !== null) headers.set(GITHUB_EGRESS_ORGANIZATION_HEADER, overrides.org ?? ORG);
  headers.set(GITHUB_EGRESS_REQUEST_ID_HEADER, REQUEST_ID);
  headers.set('authorization', GITHUB_AUTHORIZATION);
  headers.set('accept', 'application/vnd.github+json');
  for (const [name, value] of Object.entries(overrides.headers ?? {})) headers.set(name, value);
  return {
    method: overrides.method ?? 'GET',
    target: overrides.target ?? REST_TARGET,
    headers,
    body: overrides.body ?? null,
    signal: new AbortController().signal,
  };
}

async function readAll(body: Readable | null): Promise<string> {
  if (body === null) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}

async function readJson(response: EgressResponse): Promise<unknown> {
  return JSON.parse(await readAll(response.body));
}

describe('/healthz', () => {
  it('answers without credentials and without a log line', async () => {
    const { egress, lines } = setup();
    const response = await egress(request({ token: null, org: null, target: '/healthz' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain;charset=UTF-8');
    await expect(readAll(response.body)).resolves.toBe('ok\n');
    expect(lines).toEqual([]);
  });
});

describe('forwarding', () => {
  it('forwards validated trace headers and drops malformed ones', async () => {
    const { egress, calls } = setup();
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const malformedTracestate = 'v'.repeat(513);

    await readAll(
      (
        await egress(
          request({
            headers: { traceparent, tracestate: 'vendor=value,other=two' },
          })
        )
      ).body
    );
    await readAll(
      (
        await egress(
          request({
            headers: { traceparent: 'not-a-traceparent', tracestate: 'vendor=value' },
          })
        )
      ).body
    );
    await readAll(
      (
        await egress(
          request({
            headers: { traceparent, tracestate: malformedTracestate },
          })
        )
      ).body
    );

    expect(calls).toHaveLength(3);
    expect(calls[0]?.request.headers.get('traceparent')).toBe(traceparent);
    expect(calls[0]?.request.headers.get('tracestate')).toBe('vendor=value,other=two');
    expect(calls[1]?.request.headers.get('traceparent')).toBeNull();
    expect(calls[1]?.request.headers.get('tracestate')).toBeNull();
    expect(calls[2]?.request.headers.get('traceparent')).toBe(traceparent);
    expect(calls[2]?.request.headers.get('tracestate')).toBeNull();
  });

  it('forwards a REST call with the allowlisted headers only', async () => {
    const { egress, calls, lines } = setup();
    const response = await egress(
      request({
        headers: { 'x-kilo-egress-extra': 'dropped', authorization: GITHUB_AUTHORIZATION },
      })
    );

    expect(response.status).toBe(200);
    await expect(readJson(response)).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    const call = calls[0].request;
    expect(call.host).toBe('api.github.com');
    expect(call.path).toBe('/repos/o/r/issues?state=open&per_page=50');
    expect(call.method).toBe('GET');
    expect(call.headers.get('authorization')).toBe(GITHUB_AUTHORIZATION);
    expect(call.headers.get('accept')).toBe('application/vnd.github+json');
    expect(call.headers.get('user-agent')).toBe(`kilo-github-egress (${CALLER})`);
    expect(call.headers.get(GITHUB_EGRESS_AUTHORIZATION_HEADER)).toBeNull();
    expect(call.headers.get(GITHUB_EGRESS_ORGANIZATION_HEADER)).toBeNull();
    expect(call.headers.get('x-kilo-egress-extra')).toBeNull();
    expect(call.body).toBeNull();
    expect(response.headers.get(GITHUB_EGRESS_REQUEST_ID_HEADER)).toBe(REQUEST_ID);
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      event: GITHUB_EGRESS_REQUEST_EVENT,
      egress_request_id: REQUEST_ID,
      caller: CALLER,
      org: ORG,
      host: 'api.github.com',
      method: 'GET',
      status: 200,
      environment: 'production',
    });
  });

  it('forwards a GraphQL body and its content type', async () => {
    const payload = '{"query":"{viewer{login}}"}';
    const { egress, calls } = setup();
    const response = await egress(
      request({
        method: 'POST',
        target: `/${CALLER}/api.github.com/graphql`,
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
        },
        body: Readable.from([Buffer.from(payload)]),
      })
    );

    expect(response.status).toBe(200);
    expect(calls[0].request.method).toBe('POST');
    expect(calls[0].request.path).toBe('/graphql');
    expect(calls[0].request.headers.get('content-type')).toBe('application/json');
    expect(calls[0].request.headers.get('content-length')).toBe(String(Buffer.byteLength(payload)));
    await expect(readAll(calls[0].request.body)).resolves.toBe(payload);
  });

  it('forwards to github.com with the git audience', async () => {
    const { egress, calls } = setup();
    const response = await egress(
      request({
        token: gitToken,
        target: `/${CALLER}/github.com/o/r.git/info/refs?service=git-upload-pack`,
      })
    );

    expect(response.status).toBe(200);
    expect(calls[0].request.host).toBe('github.com');
    expect(calls[0].request.path).toBe('/o/r.git/info/refs?service=git-upload-pack');
  });

  it('accepts the shipped cloudflare-security-sync workload', async () => {
    const token = await serviceToken(issuer, {
      caller: 'cloudflare-security-sync',
      audience: GITHUB_EGRESS_REST_AUDIENCE,
    });
    const { egress, calls } = setup();
    const response = await egress(
      request({ token, target: '/cloudflare-security-sync/api.github.com/repos/o/r' })
    );

    expect(response.status).toBe(200);
    expect(calls[0].request.path).toBe('/repos/o/r');
  });

  it('allows a doubled separator in the query', async () => {
    const { egress, calls } = setup();
    const response = await egress(
      request({ target: `/${CALLER}/api.github.com/repos/o/r?q=a//b` })
    );

    expect(response.status).toBe(200);
    expect(calls[0].request.path).toBe('/repos/o/r?q=a//b');
  });

  it('returns a redirect without Location and never follows it', async () => {
    let forwarded = 0;
    const { egress } = setup({
      forward: async () => {
        forwarded += 1;
        return responseOf('moved', {
          status: 302,
          headers: { location: 'https://evil.example/', 'content-type': 'text/plain' },
        });
      },
    });
    const response = await egress(request());

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBeNull();
    expect(forwarded).toBe(1);
    await expect(readAll(response.body)).resolves.toBe('moved');
  });

  it('forwards only the response headers on the allowlist', async () => {
    const { egress } = setup();
    const response = await egress(request());

    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('etag')).toBe('"abc"');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('x-secret')).toBeNull();
  });

  it('forwards the upstream native Readable body without bridging or wrapping', async () => {
    const upstreamBody = Readable.from([Buffer.from('chunk')]);
    const { egress } = setup({
      forward: async () => ({
        status: 200,
        headers: new Headers({ 'content-type': 'text/plain' }),
        body: upstreamBody,
      }),
    });
    const response = await egress(request());

    expect(response.body).toBe(upstreamBody);
    expect(response.body).toBeInstanceOf(Readable);
    await expect(readAll(response.body)).resolves.toBe('chunk');
  });
});

describe('content encoding', () => {
  it('forwards a gzip content encoding with the upload body', async () => {
    const { egress, calls } = setup();
    const response = await egress(
      request({
        method: 'POST',
        target: `/${CALLER}/github.com/o/r.git/git-upload-pack`,
        token: gitToken,
        headers: {
          'content-encoding': 'gzip',
          'content-type': 'application/x-git-upload-pack-request',
        },
        body: Readable.from([Buffer.from('compressed-request')]),
      })
    );

    expect(response.status).toBe(200);
    expect(calls[0].request.headers.get('content-encoding')).toBe('gzip');
    await expect(readAll(calls[0].request.body)).resolves.toBe('compressed-request');
  });

  it('refuses an unsupported content encoding', async () => {
    const { egress, lines } = setup();
    const response = await egress(
      request({
        method: 'POST',
        target: `/${CALLER}/api.github.com/graphql`,
        headers: { 'content-encoding': 'br' },
        body: Readable.from([Buffer.from('compressed')]),
      })
    );

    expect(response.status).toBe(400);
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_invalid_request');
    await expect(readJson(response)).resolves.toEqual({ error: 'content_encoding_not_allowed' });
    expect(lines[1]).toMatchObject({
      reason: 'egress_invalid_request',
      code: 'content_encoding_not_allowed',
    });
  });
});

describe('caller authentication', () => {
  it('refuses a missing token', async () => {
    const { egress, lines } = setup();
    const response = await egress(request({ token: null }));

    expect(response.status).toBe(401);
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_auth_rejected');
    expect(lines.map(line => line.event)).toEqual([
      GITHUB_EGRESS_REQUEST_EVENT,
      GITHUB_EGRESS_DENIED_EVENT,
    ]);
    expect(lines[1]).toMatchObject({ reason: 'egress_auth_rejected', code: 'missing_credential' });
    expect(lines[0]).toMatchObject({ caller: null, org: null });
    expect(lines[1]).toMatchObject({ caller: null, org: null });
  });

  it('refuses an expired token', async () => {
    const expired = await serviceToken(issuer, {
      caller: CALLER,
      audience: GITHUB_EGRESS_REST_AUDIENCE,
      expiredSecondsAgo: 120,
    });
    const { egress, lines } = setup();
    const response = await egress(request({ token: expired }));

    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toBe('application/json');
    await expect(readJson(response)).resolves.toEqual({ error: 'invalid_token' });
    expect(lines[1]).toMatchObject({ reason: 'egress_auth_rejected', code: 'expired' });
    expect(lines[0]).toMatchObject({ caller: null, org: null });
    expect(lines[1]).toMatchObject({ caller: null, org: null });
  });

  it('passes the verifier failure response headers through unchanged', async () => {
    const base = verifiersFor(issuer)[0]!;
    const verifier: EgressVerifier = {
      ...base,
      verifier: {
        ...base.verifier,
        verify: async () => ({
          ok: false,
          status: 401,
          error: 'invalid_token',
          reason: 'expired',
          headers: {
            'cache-control': 'no-store',
            'content-type': 'application/problem+json',
            'x-verifier-detail': 'verifier-header',
          },
          body: { error: 'invalid_token' },
        }),
      },
    };
    const { egress, lines } = setup({ verifiers: [verifier] });
    const response = await egress(request({ token: restToken }));

    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(response.headers.get('x-verifier-detail')).toBe('verifier-header');
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_auth_rejected');
    expect(response.headers.get(GITHUB_EGRESS_REQUEST_ID_HEADER)).toBe(REQUEST_ID);
    await expect(readJson(response)).resolves.toEqual({ error: 'invalid_token' });
    expect(lines[1]).toMatchObject({ reason: 'egress_auth_rejected', code: 'expired' });
  });

  it('refuses a token minted for another scope', async () => {
    const wrongScope = await serviceToken(issuer, {
      caller: CALLER,
      audience: GITHUB_EGRESS_REST_AUDIENCE,
      scope: `${GITHUB_EGRESS_REST_AUDIENCE}:web`,
    });
    const { egress, lines } = setup();
    const response = await egress(request({ token: wrongScope }));

    expect(response.status).toBe(403);
    expect(lines[1]).toMatchObject({ reason: 'egress_auth_rejected', code: 'scope_mismatch' });
  });

  it('refuses a token whose audience does not match the destination host', async () => {
    const { egress, lines } = setup();
    const response = await egress(
      request({ token: restToken, target: `/${CALLER}/github.com/o/r.git/info/refs` })
    );

    expect(response.status).toBe(403);
    expect(lines[1]).toMatchObject({ reason: 'egress_auth_rejected', code: 'audience' });
  });

  it('refuses a token of another workload even when the scope matches', async () => {
    const otherWorkload = await serviceToken(issuer, {
      caller: CALLER,
      audience: GITHUB_EGRESS_REST_AUDIENCE,
      clientId: 'web',
    });
    const { egress, lines } = setup();
    const response = await egress(request({ token: otherWorkload }));

    expect(response.status).toBe(403);
    expect(lines[1]).toMatchObject({ reason: 'egress_auth_rejected', code: 'caller_mismatch' });
  });

  it('selects the verifier by destination audience regardless of verifier order', async () => {
    const reversed = [...verifiersFor(issuer)].reverse();
    const { egress } = setup({ verifiers: reversed });

    const restResponse = await egress(request({ token: restToken }));
    const gitResponse = await egress(
      request({
        token: gitToken,
        target: `/${CALLER}/github.com/o/r.git/info/refs?service=git-upload-pack`,
      })
    );

    expect(restResponse.status).toBe(200);
    expect(gitResponse.status).toBe(200);
  });

  it('refuses a token signed by an unknown issuer', async () => {
    const other = await testIssuer('https://sts-other.test');
    const foreign = await serviceToken(other, {
      caller: CALLER,
      audience: GITHUB_EGRESS_REST_AUDIENCE,
    });
    const { egress } = setup();
    const response = await egress(request({ token: foreign }));

    expect(response.status).toBe(401);
  });
});

describe('factory caller', () => {
  let factoryToken: string;

  beforeAll(async () => {
    factoryToken = await serviceToken(issuer, {
      caller: 'factory',
      audience: GITHUB_EGRESS_REST_AUDIENCE,
    });
  });

  it('forwards to api.github.com on its own path', async () => {
    const { egress, calls } = setup();
    const response = await egress(
      request({ token: factoryToken, target: '/factory/api.github.com/repos/o/r' })
    );

    expect(response.status).toBe(200);
    expect(calls[0].request.host).toBe('api.github.com');
    expect(calls[0].request.path).toBe('/repos/o/r');
  });

  it.each([
    ["another caller's path", '/web/api.github.com/repos/o/r', 'scope_mismatch'],
    ['github.com', '/factory/github.com/o/r.git/info/refs', 'audience'],
  ])('refuses %s', async (_label, target, code) => {
    const { egress, calls, lines } = setup();
    const response = await egress(request({ token: factoryToken, target }));

    expect(response.status).toBe(403);
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_auth_rejected');
    expect(lines[1]).toMatchObject({ reason: 'egress_auth_rejected', code });
    expect(calls).toEqual([]);
  });
});

describe('organization header', () => {
  it('refuses a missing organization', async () => {
    const { egress, lines } = setup();
    const response = await egress(request({ org: null }));

    expect(response.status).toBe(400);
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_invalid_request');
    expect(lines[1]).toMatchObject({ reason: 'egress_invalid_request', code: 'org_missing' });
  });

  it('refuses an organization that is not a UUID', async () => {
    const { egress, lines } = setup();
    const response = await egress(request({ org: '../../etc/passwd' }));

    expect(response.status).toBe(400);
    expect(lines[1]).toMatchObject({ reason: 'egress_invalid_request', code: 'org_malformed' });
  });
});

describe('untrusted input', () => {
  it('replaces a request id that is not a UUID and never logs it', async () => {
    const { egress, lines } = setup({ requestId: () => GENERATED_ID });
    const response = await egress(
      request({ headers: { [GITHUB_EGRESS_REQUEST_ID_HEADER]: 'not-a-uuid' } })
    );

    expect(response.headers.get(GITHUB_EGRESS_REQUEST_ID_HEADER)).toBe(GENERATED_ID);
    expect(lines[0]).toMatchObject({ egress_request_id: GENERATED_ID });
    expect(JSON.stringify(lines)).not.toContain('not-a-uuid');
  });

  it('does not log an untrusted caller segment', async () => {
    const { egress, lines } = setup();
    const response = await egress(request({ target: '/Bad_Caller/api.github.com/repos' }));

    expect(response.status).toBe(400);
    expect(lines[0]).toMatchObject({ caller: null, org: null, host: null });
    expect(lines[1]).toMatchObject({ caller: null, org: null, code: 'caller_invalid' });
  });
});

describe('destination allowlist', () => {
  it('refuses a host outside the allowlist', async () => {
    const { egress, calls, lines } = setup();
    const response = await egress(request({ target: `/${CALLER}/evil.example/repos/o/r` }));

    expect(response.status).toBe(403);
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_host_denied');
    expect(lines[1]).toMatchObject({ code: 'host_not_allowed' });
    expect(calls).toEqual([]);
  });

  it('refuses an IP literal', async () => {
    const { egress, calls, lines } = setup();
    const response = await egress(request({ target: `/${CALLER}/140.82.112.3/repos/o/r` }));

    expect(response.status).toBe(403);
    expect(lines[1]).toMatchObject({ code: 'host_not_allowed' });
    expect(calls).toEqual([]);
  });

  it.each(['api.github.com:443', 'API.github.com', 'api.github.com.'])(
    'refuses the host form %s',
    async host => {
      const { egress, lines } = setup();
      const response = await egress(request({ target: `/${CALLER}/${host}/repos/o/r` }));

      expect(response.status).toBe(403);
      expect(lines[1]).toMatchObject({ code: 'host_not_allowed' });
    }
  );

  it.each([
    `/repos/../admin`,
    `/repos/%2e%2e/admin`,
    `/repos/%2E%2E/admin`,
    `/repos/o%2Fr`,
    `/repos/o%5Cr`,
  ])('refuses the path escape %s', async path => {
    const { egress, calls, lines } = setup();
    const response = await egress(request({ target: `/${CALLER}/api.github.com${path}` }));

    expect(response.status).toBe(403);
    expect(lines[1]).toMatchObject({ code: 'path_not_allowed' });
    expect(calls).toEqual([]);
  });

  it.each([
    'repo',
    `/${CALLER}`,
    `/${CALLER}//repos`,
    `/${CALLER}/api.github.com/repos//o/r`,
    `/${CALLER}/api.github.com/repos\\o`,
    `/${CALLER}/api.github.com/repos#fragment`,
    `/Bad_Caller/api.github.com/repos`,
  ])('refuses the malformed target %s', async target => {
    const { egress, calls, lines } = setup();
    const response = await egress(request({ target }));

    expect(response.status).toBe(400);
    expect(lines[1]).toMatchObject({ reason: 'egress_invalid_request' });
    expect(calls).toEqual([]);
  });
});

describe('limits', () => {
  it('shares the per-caller limit across organizations', async () => {
    const { egress, advance, lines } = setup({
      limits: { orgPerMinute: 100, callerPerMinute: 2, maxInFlightPerCaller: 32 },
    });

    expect((await egress(request({ org: ORG }))).status).toBe(200);
    expect((await egress(request({ org: OTHER_ORG }))).status).toBe(200);
    const limited = await egress(request({ org: ORG }));
    expect(limited.status).toBe(503);
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(limited.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_unavailable');
    expect(lines.at(-1)).toMatchObject({ code: 'rate_limited_caller' });

    advance(60_000);
    expect((await egress(request({ org: OTHER_ORG }))).status).toBe(200);
  });

  it('shares the per-organization limit across callers', async () => {
    const { egress, lines } = setup({
      limits: { orgPerMinute: 2, callerPerMinute: 100, maxInFlightPerCaller: 32 },
    });

    expect((await egress(request({ org: ORG }))).status).toBe(200);
    expect(
      (
        await egress(
          request({ token: webToken, org: ORG, target: '/web/api.github.com/repos/o/r' })
        )
      ).status
    ).toBe(200);
    const limited = await egress(request({ org: ORG }));
    expect(limited.status).toBe(503);
    expect(lines.at(-1)).toMatchObject({ code: 'rate_limited_org' });
    expect(
      (
        await egress(
          request({ token: webToken, org: OTHER_ORG, target: '/web/api.github.com/repos/o/r' })
        )
      ).status
    ).toBe(200);
  });

  it('counts one organization whatever the header case', async () => {
    const { egress, lines } = setup({
      limits: { orgPerMinute: 1, callerPerMinute: 100, maxInFlightPerCaller: 32 },
    });
    const org = '00000000-0000-4000-8000-00000000000a';

    expect((await egress(request({ org }))).status).toBe(200);
    const limited = await egress(request({ org: org.toUpperCase() }));
    expect(limited.status).toBe(503);
    expect(lines.at(-1)).toMatchObject({ code: 'rate_limited_org', org });
  });

  it('releases the in-flight slot when the caller aborts', async () => {
    let calls = 0;
    const { egress } = setup({
      limits: { orgPerMinute: 100, callerPerMinute: 100, maxInFlightPerCaller: 1 },
      forward: async request => {
        calls += 1;
        if (calls > 1) return responseOf(null, { status: 200 });
        if (request.signal.aborted) throw new UpstreamError('aborted');
        return await new Promise<UpstreamResponse>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new UpstreamError('aborted')), {
            once: true,
          });
        });
      },
    });
    const controller = new AbortController();
    const first = egress({ ...request(), signal: controller.signal });
    controller.abort();

    expect((await first).status).toBe(502);
    expect((await egress(request())).status).toBe(200);
  });

  it('bounds in-flight requests per caller until the body ends', async () => {
    const { egress, lines } = setup({
      limits: { orgPerMinute: 100, callerPerMinute: 100, maxInFlightPerCaller: 1 },
      forward: async () => responseOf(new Readable({ read() {} })),
    });

    const first = await egress(request());
    expect(first.status).toBe(200);
    const limited = await egress(request());
    expect(limited.status).toBe(503);
    expect(lines.at(-1)).toMatchObject({ code: 'busy_caller' });

    const firstBody = first.body;
    if (firstBody === null) throw new Error('expected a response body');
    const closed = once(firstBody, 'close');
    firstBody.destroy();
    await closed;
    expect((await egress(request())).status).toBe(200);
  });

  it('releases the in-flight slot when the forwarded body ends normally', async () => {
    const upstreamBody = new PassThrough();
    let calls = 0;
    const { egress } = setup({
      limits: { orgPerMinute: 100, callerPerMinute: 100, maxInFlightPerCaller: 1 },
      forward: async () => {
        calls += 1;
        return responseOf(calls === 1 ? upstreamBody : null);
      },
    });

    const first = await egress(request());
    expect(first.body).toBe(upstreamBody);
    expect((await egress(request())).status).toBe(503);

    upstreamBody.end('done');
    await expect(readAll(first.body)).resolves.toBe('done');
    expect((await egress(request())).status).toBe(200);
  });

  it('sweeps expired windows before evicting a refreshed active organization at capacity', () => {
    let now = 1_700_000_000_000;
    const limits = createLimits(
      { orgPerMinute: 1, callerPerMinute: 100_000, maxInFlightPerCaller: 32 },
      () => now
    );
    expect(limits.takeOrg(ORG).allowed).toBe(true);
    for (let index = 0; index < 9_999; index += 1) {
      expect(limits.takeOrg(`expired-org-${index}`).allowed).toBe(true);
    }
    // Advance past the first window, refresh ORG, and insert new keys past MAX_KEYS.
    now += 60_000;
    expect(limits.takeOrg(ORG).allowed).toBe(true);
    expect(limits.takeOrg('fresh-org-1').allowed).toBe(true);
    expect(limits.takeOrg('fresh-org-2').allowed).toBe(true);
    // ORG's refreshed window must still be enforced, not evicted ahead of expired keys.
    expect(limits.takeOrg(ORG).allowed).toBe(false);
  });
});

describe('request body size limit', () => {
  it('refuses a declared Content-Length above maxRequestBytes before forwarding', async () => {
    const { egress, calls, lines } = setup({ maxRequestBytes: 16 });
    const response = await egress(
      request({
        method: 'POST',
        target: `/${CALLER}/api.github.com/graphql`,
        headers: { 'content-type': 'application/json', 'content-length': '17' },
        body: Readable.from([Buffer.from('0123456789abcdefX')]),
      })
    );

    expect(response.status).toBe(413);
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_invalid_request');
    await expect(readJson(response)).resolves.toEqual({ error: 'request_too_large' });
    expect(calls).toEqual([]);
    expect(lines[1]).toMatchObject({
      event: GITHUB_EGRESS_DENIED_EVENT,
      reason: 'egress_invalid_request',
      code: 'request_too_large',
      caller: CALLER,
      org: ORG,
    });
  });

  it.each(['-1', 'abc', '10, 10'])('refuses malformed Content-Length %s', async value => {
    const { egress, calls, lines } = setup({ maxRequestBytes: 16 });
    const response = await egress(
      request({
        method: 'POST',
        target: `/${CALLER}/api.github.com/graphql`,
        headers: { 'content-type': 'application/json', 'content-length': value },
      })
    );

    expect(response.status).toBe(400);
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_invalid_request');
    await expect(readJson(response)).resolves.toEqual({ error: 'content_length_invalid' });
    expect(calls).toEqual([]);
    expect(lines[1]).toMatchObject({ code: 'content_length_invalid' });
  });

  it('allows a request body of exact size maxRequestBytes', async () => {
    const payload = 'a'.repeat(16);
    const { egress, calls } = setup({ maxRequestBytes: 16 });
    const response = await egress(
      request({
        method: 'POST',
        target: `/${CALLER}/api.github.com/graphql`,
        headers: { 'content-type': 'application/json', 'content-length': '16' },
        body: Readable.from([Buffer.from(payload)]),
      })
    );

    expect(response.status).toBe(200);
    await expect(readAll(calls[0].request.body)).resolves.toBe(payload);
  });

  it('refuses a streamed upload exceeding maxRequestBytes and releases the caller slot', async () => {
    const upstreamChunks: Buffer[] = [];
    const server = createServer((incoming, response) => {
      incoming.on('data', chunk => upstreamChunks.push(Buffer.from(chunk)));
      incoming.on('end', () => {
        response.writeHead(200);
        response.end('accepted');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const forward = createUpstream({
      resolve: async () => '140.82.112.3',
      request: options => httpRequest({ ...options, hostname: '127.0.0.1', port, agent: false }),
      upstreamTimeoutMs: 2_000,
    });
    const { egress, lines } = setup({
      forward,
      maxRequestBytes: 16,
      limits: { orgPerMinute: 100, callerPerMinute: 100, maxInFlightPerCaller: 1 },
    });
    const body = new PassThrough();
    try {
      const pending = egress(
        request({
          method: 'POST',
          target: `/${CALLER}/api.github.com/graphql`,
          headers: { 'content-type': 'application/json' },
          body,
        })
      );
      body.write('0123456789');
      body.write('abcdef-overflow');

      const response = await pending;
      expect(response.status).toBe(413);
      expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_invalid_request');
      await expect(readJson(response)).resolves.toEqual({ error: 'request_too_large' });
      expect(lines.at(-1)).toMatchObject({
        event: GITHUB_EGRESS_DENIED_EVENT,
        reason: 'egress_invalid_request',
        code: 'request_too_large',
      });
      expect(Buffer.concat(upstreamChunks).length).toBeLessThanOrEqual(16);
      expect(body.destroyed).toBe(false);

      // Slot was released cleanly; a valid request within the cap succeeds.
      const ok = await egress(
        request({
          method: 'POST',
          target: `/${CALLER}/api.github.com/graphql`,
          headers: { 'content-type': 'application/json', 'content-length': '4' },
          body: Readable.from([Buffer.from('good')]),
        })
      );
      expect(ok.status).toBe(200);
    } finally {
      body.destroy();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('refuses a streamed upload when actual bytes exceed declared Content-Length below maxRequestBytes', async () => {
    const rawChunks: Buffer[] = [];
    const sockets = new Set<Socket>();
    const prefixReceived = Promise.withResolvers<void>();
    const connectionClosed = Promise.withResolvers<void>();
    const server = createTcpServer(socket => {
      sockets.add(socket);
      socket.on('data', chunk => {
        rawChunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(rawChunks).toString('utf8');
        const sep = raw.indexOf('\r\n\r\n');
        if (sep !== -1 && raw.slice(sep + 4).includes('123')) {
          prefixReceived.resolve();
        }
      });
      socket.on('close', () => {
        sockets.delete(socket);
        connectionClosed.resolve();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const forward = createUpstream({
      resolve: async () => '140.82.112.3',
      request: options => httpRequest({ ...options, hostname: '127.0.0.1', port, agent: false }),
      upstreamTimeoutMs: 2_000,
    });
    const { egress, lines } = setup({ forward, maxRequestBytes: 100 });
    const body = new PassThrough();
    try {
      const pending = egress(
        request({
          method: 'POST',
          target: `/${CALLER}/api.github.com/graphql`,
          headers: { 'content-type': 'application/json', 'content-length': '5' },
          body,
        })
      );
      body.write('123');
      // Wait for the valid 3-byte prefix to reach the raw TCP upstream before sending overflow bytes.
      await prefixReceived.promise;
      body.write('4567890');

      const response = await pending;
      await connectionClosed.promise;
      expect(response.status).toBe(400);
      expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_invalid_request');
      await expect(readJson(response)).resolves.toEqual({ error: 'content_length_mismatch' });
      expect(lines.at(-1)).toMatchObject({ code: 'content_length_mismatch' });
      // Raw TCP wire capture proves the overflowing chunk never reached the upstream socket.
      const raw = Buffer.concat(rawChunks).toString('utf8');
      const sep = raw.indexOf('\r\n\r\n');
      expect(sep).toBeGreaterThan(0);
      expect(raw.slice(sep + 4)).toBe('123');
      expect(body.destroyed).toBe(false);
    } finally {
      body.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('refuses a streamed upload when actual bytes are fewer than declared Content-Length', async () => {
    const forward: Upstream = async upstreamReq => {
      if (upstreamReq.body !== null) {
        for await (const _chunk of upstreamReq.body) {
          // consume until flush detects truncation
        }
      }
      return responseOf('ok');
    };
    const { egress, lines } = setup({ forward, maxRequestBytes: 100 });
    const response = await egress(
      request({
        method: 'POST',
        target: `/${CALLER}/api.github.com/graphql`,
        headers: { 'content-type': 'application/json', 'content-length': '10' },
        body: Readable.from([Buffer.from('short')]),
      })
    );

    expect(response.status).toBe(400);
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_invalid_request');
    await expect(readJson(response)).resolves.toEqual({ error: 'content_length_mismatch' });
    expect(lines.at(-1)).toMatchObject({ code: 'content_length_mismatch' });
  });

  it('returns 413 with Connection: close for a chunked upload over maxRequestBytes through the HTTP server', async () => {
    const upstreamServer = createServer((incoming, response) => {
      incoming.resume();
      incoming.on('end', () => {
        response.writeHead(200);
        response.end('ok');
      });
    });
    upstreamServer.listen(0, '127.0.0.1');
    await once(upstreamServer, 'listening');
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    const forward = createUpstream({
      resolve: async () => '140.82.112.3',
      request: options =>
        httpRequest({ ...options, hostname: '127.0.0.1', port: upstreamPort, agent: false }),
      upstreamTimeoutMs: 2_000,
    });
    const { egress } = setup({ forward, maxRequestBytes: 16 });
    const server = createEgressServer(egress);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const result = await new Promise<{
        status: number | undefined;
        refusal: string | string[] | undefined;
        connection: string | undefined;
        body: string;
      }>((resolve, reject) => {
        const clientReq = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            method: 'POST',
            path: `/${CALLER}/api.github.com/graphql`,
            headers: {
              [GITHUB_EGRESS_AUTHORIZATION_HEADER]: `Bearer ${restToken}`,
              [GITHUB_EGRESS_ORGANIZATION_HEADER]: ORG,
              [GITHUB_EGRESS_REQUEST_ID_HEADER]: REQUEST_ID,
              authorization: GITHUB_AUTHORIZATION,
              'content-type': 'application/json',
              'transfer-encoding': 'chunked',
            },
            agent: false,
          },
          async res => {
            try {
              const chunks: Buffer[] = [];
              for await (const chunk of res) chunks.push(Buffer.from(chunk));
              resolve({
                status: res.statusCode,
                refusal: res.headers[GITHUB_EGRESS_REFUSAL_HEADER],
                connection: res.headers.connection,
                body: Buffer.concat(chunks).toString(),
              });
            } catch (error) {
              reject(error);
            } finally {
              clientReq.destroy();
            }
          }
        );
        clientReq.on('error', () => undefined);
        clientReq.write('0123456789');
        clientReq.write('abcdef-too-large');
      });

      expect(result.status).toBe(413);
      expect(result.refusal).toBe('egress_invalid_request');
      expect(result.connection).toBe('close');
      expect(JSON.parse(result.body)).toEqual({ error: 'request_too_large' });
    } finally {
      server.closeAllConnections();
      upstreamServer.closeAllConnections();
      await Promise.all([
        new Promise<void>(resolve => server.close(() => resolve())),
        new Promise<void>(resolve => upstreamServer.close(() => resolve())),
      ]);
    }
  });
});

describe('upstream failures', () => {
  it.each([
    ['destination_denied', 403, 'egress_host_denied', 'destination_denied'],
    ['dns_unavailable', 502, 'egress_unavailable', 'dns_unavailable'],
    ['tls_failed', 502, 'egress_tls_failed', 'tls_failed'],
    ['timeout', 504, 'egress_timeout', 'upstream_timeout'],
    ['connection_failed', 502, 'egress_unavailable', 'connect_failed'],
  ] as const)('maps %s to its status and reason', async (code, status, reason, logCode) => {
    const { egress, lines } = setup({
      forward: async () => {
        throw new UpstreamError(code);
      },
    });
    const response = await egress(request());

    expect(response.status).toBe(status);
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe(reason);
    expect(lines[1]).toMatchObject({ reason, code: logCode });
  });

  it('enforces the overall deadline during upstream forwarding and returns the typed timeout', async () => {
    vi.useFakeTimers();
    try {
      let signalAborted = false;
      const forwardEntered = Promise.withResolvers<void>();
      const { egress, lines } = setup({
        requestDeadlineMs: 30,
        verifiers: passThroughVerifiers(),
        forward: request => {
          forwardEntered.resolve();
          return new Promise((_resolve, reject) => {
            request.signal.addEventListener(
              'abort',
              () => {
                signalAborted = true;
                reject(new UpstreamError('aborted'));
              },
              { once: true }
            );
          });
        },
      });
      const pending = egress(request());
      await forwardEntered.promise;
      vi.advanceTimersByTime(31);
      const response = await pending;

      expect(response.status).toBe(504);
      expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_timeout');
      expect(lines[1]).toMatchObject({ reason: 'egress_timeout', code: 'upstream_timeout' });
      expect(signalAborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns the typed timeout when upstream forwarding ignores the abort signal', async () => {
    vi.useFakeTimers();
    try {
      const forwardEntered = Promise.withResolvers<void>();
      const { egress, lines } = setup({
        requestDeadlineMs: 30,
        verifiers: passThroughVerifiers(),
        forward: () => {
          forwardEntered.resolve();
          return new Promise<UpstreamResponse>(() => undefined);
        },
      });
      const pending = egress(request());
      await forwardEntered.promise;
      vi.advanceTimersByTime(31);
      const response = await pending;

      expect(response.status).toBe(504);
      expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_timeout');
      expect(lines[1]).toMatchObject({ reason: 'egress_timeout', code: 'upstream_timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('destroys a response body that resolves after the deadline', async () => {
    vi.useFakeTimers();
    try {
      const body = new PassThrough();
      let resolveForward: ((response: UpstreamResponse) => void) | undefined;
      const forwardEntered = Promise.withResolvers<void>();
      const { egress } = setup({
        requestDeadlineMs: 20,
        verifiers: passThroughVerifiers(),
        forward: () => {
          forwardEntered.resolve();
          return new Promise<UpstreamResponse>(resolve => {
            resolveForward = resolve;
          });
        },
      });
      const pending = egress(request());
      await forwardEntered.promise;
      vi.advanceTimersByTime(21);
      const response = await pending;

      expect(response.status).toBe(504);
      resolveForward?.(responseOf(body));
      await Promise.resolve();
      await Promise.resolve();
      expect(body.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not invoke STS verification when the deadline has already elapsed', async () => {
    vi.useFakeTimers();
    try {
      let verifyCalls = 0;
      const { egress, lines } = setup({
        requestDeadlineMs: 30,
        verifiers: [
          {
            environment: 'production',
            audience: GITHUB_EGRESS_REST_AUDIENCE,
            verifier: {
              verify: () => {
                verifyCalls += 1;
                return new Promise<never>(() => undefined);
              },
            } as unknown as EgressVerifier['verifier'],
          },
        ],
      });
      const base = request();
      const headers = new Proxy(base.headers, {
        get(target, property) {
          if (property === 'get') {
            return (name: string) => {
              if (name === GITHUB_EGRESS_AUTHORIZATION_HEADER) vi.advanceTimersByTime(31);
              return target.get(name);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const response = await egress({ ...base, headers });

      expect(response.status).toBe(504);
      expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_timeout');
      expect(lines[1]).toMatchObject({ reason: 'egress_timeout', code: 'upstream_timeout' });
      expect(verifyCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not invoke upstream forwarding when the deadline has already elapsed', async () => {
    vi.useFakeTimers();
    try {
      let forwardCalls = 0;
      const { egress, lines } = setup({
        requestDeadlineMs: 30,
        forward: () => {
          forwardCalls += 1;
          return Promise.resolve(responseOf('late'));
        },
      });
      const base = request();
      const headers = new Proxy(base.headers, {
        get(target, property) {
          if (property === 'get') {
            return (name: string) => {
              if (name === 'accept') vi.advanceTimersByTime(31);
              return target.get(name);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const response = await egress({ ...base, headers });

      expect(response.status).toBe(504);
      expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_timeout');
      expect(lines[1]).toMatchObject({ reason: 'egress_timeout', code: 'upstream_timeout' });
      expect(forwardCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces the overall deadline while STS verification is pending', async () => {
    const { egress, lines } = setup({
      requestDeadlineMs: 30,
      verifiers: [
        {
          environment: 'production',
          audience: GITHUB_EGRESS_REST_AUDIENCE,
          verifier: {
            verify: () => new Promise<never>(() => undefined),
          } as unknown as EgressVerifier['verifier'],
        },
      ],
    });
    const response = await egress(request());

    expect(response.status).toBe(504);
    expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_timeout');
    expect(lines[1]).toMatchObject({ reason: 'egress_timeout', code: 'upstream_timeout' });
  });

  it('releases the caller slot when upstream setup times out', async () => {
    let calls = 0;
    const { egress, lines } = setup({
      limits: { orgPerMinute: 100, callerPerMinute: 100, maxInFlightPerCaller: 1 },
      forward: async () => {
        calls += 1;
        if (calls === 1) throw new UpstreamError('timeout');
        return responseOf('ok');
      },
    });
    const first = await egress(request());

    expect(first.status).toBe(504);
    expect(first.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_timeout');
    expect(lines[1]).toMatchObject({ code: 'upstream_timeout' });
    expect((await egress(request())).status).toBe(200);
  });

  it('returns the refusal without destroying the caller body when the upstream closes mid-upload', async () => {
    const received = Promise.withResolvers<void>();
    const server = createServer(request => {
      request.once('data', () => {
        received.resolve();
        request.socket.destroy();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const forward = createUpstream({
      resolve: async () => '140.82.112.3',
      request: options => httpRequest({ ...options, hostname: '127.0.0.1', port, agent: false }),
      upstreamTimeoutMs: 2_000,
    });
    const { egress } = setup({ forward });
    const body = new PassThrough();
    try {
      const pending = egress(
        request({
          method: 'POST',
          target: `/${CALLER}/api.github.com/graphql`,
          headers: { 'content-type': 'application/json' },
          body,
        })
      );
      body.write('{"query":"{viewer{login}}"}');
      await received.promise;
      const response = await pending;
      await new Promise(resolve => setTimeout(resolve, 20));

      expect(response.status).toBe(502);
      expect(response.headers.get(GITHUB_EGRESS_REFUSAL_HEADER)).toBe('egress_unavailable');
      await expect(readJson(response)).resolves.toEqual({ error: 'connect_failed' });
      expect(body.destroyed).toBe(false);
      body.end();
    } finally {
      body.destroy();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('logs a response that exceeds the streamed limit', async () => {
    const { egress, lines } = setup({
      forward: async (_request, hooks) => ({
        status: 200,
        headers: new Headers(),
        body: new Readable({
          read() {
            // The hook fires on the first read, as the transport's byte counter does, not when
            // the stream is created.
            hooks.responseTooLarge();
            this.destroy(new Error('response_too_large'));
          },
        }),
      }),
    });
    const response = await egress(request());
    await expect(readAll(response.body)).rejects.toThrow();
    expect(lines.map(line => line.event)).toEqual([
      GITHUB_EGRESS_REQUEST_EVENT,
      GITHUB_EGRESS_DENIED_EVENT,
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({
      reason: 'egress_response_too_large',
      code: 'response_too_large',
    });
  });

  it('logs one correlated line when the upstream body resets', async () => {
    const { egress, lines } = setup({
      forward: async () => ({
        status: 200,
        headers: new Headers(),
        body: new Readable({
          read() {
            this.destroy(new Error('reset'));
          },
        }),
      }),
    });
    const response = await egress(request());
    await expect(readAll(response.body)).rejects.toThrow();

    expect(lines.map(line => line.event)).toEqual([
      GITHUB_EGRESS_REQUEST_EVENT,
      GITHUB_EGRESS_DENIED_EVENT,
    ]);
    expect(lines[1]).toMatchObject({
      code: 'response_reset',
      egress_request_id: REQUEST_ID,
      status: 200,
    });
  });

  it('logs a caller disconnect with its own code', async () => {
    const { egress, lines } = setup({
      forward: async () => responseOf(new Readable({ read() {} })),
    });
    const response = await egress(request());
    const body = response.body;
    if (body === null) throw new Error('expected a response body');
    const closed = once(body, 'close');
    body.destroy();
    await closed;

    expect(lines.map(line => line.event)).toEqual([
      GITHUB_EGRESS_REQUEST_EVENT,
      GITHUB_EGRESS_DENIED_EVENT,
    ]);
    expect(lines[1]).toMatchObject({ code: 'client_closed' });
  });

  it('logs a caller disconnect during streaming as client_closed and releases the slot', async () => {
    const upstreamBody = new PassThrough();
    let calls = 0;
    const { egress, lines } = setup({
      limits: { orgPerMinute: 100, callerPerMinute: 100, maxInFlightPerCaller: 1 },
      forward: async () => {
        calls += 1;
        return responseOf(calls === 1 ? upstreamBody : null);
      },
    });
    const server = createEgressServer(egress);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const clientRequest = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path: REST_TARGET,
            headers: {
              [GITHUB_EGRESS_AUTHORIZATION_HEADER]: `Bearer ${restToken}`,
              [GITHUB_EGRESS_ORGANIZATION_HEADER]: ORG,
              [GITHUB_EGRESS_REQUEST_ID_HEADER]: REQUEST_ID,
              authorization: GITHUB_AUTHORIZATION,
            },
            agent: false,
          },
          resolve
        );
        clientRequest.once('error', reject);
        clientRequest.end();
      });
      expect(response.statusCode).toBe(200);

      const closed = new Promise<void>(resolve => upstreamBody.once('close', () => resolve()));
      response.destroy();
      await closed;

      expect(lines.map(line => line.event)).toEqual([
        GITHUB_EGRESS_REQUEST_EVENT,
        GITHUB_EGRESS_DENIED_EVENT,
      ]);
      expect(lines[1]).toMatchObject({ code: 'client_closed' });

      expect((await egress(request())).status).toBe(200);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('request id', () => {
  it('generates one when the caller sends no valid id', async () => {
    const { egress, lines } = setup({ requestId: () => GENERATED_ID });
    const response = await egress(
      request({ headers: { [GITHUB_EGRESS_REQUEST_ID_HEADER]: 'not a valid id' } })
    );

    expect(response.headers.get(GITHUB_EGRESS_REQUEST_ID_HEADER)).toBe(GENERATED_ID);
    expect(lines[0].egress_request_id).toBe(GENERATED_ID);
  });

  it('echoes a caller id on a refusal', async () => {
    const { egress } = setup();
    const response = await egress(request({ token: null }));

    expect(response.headers.get(GITHUB_EGRESS_REQUEST_ID_HEADER)).toBe(REQUEST_ID);
  });
});

describe('logs', () => {
  it('never carries a query, header, token or body', async () => {
    const { egress, lines } = setup();
    await egress(request({ headers: { authorization: 'Bearer ghs_sensitive_token' } }));

    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain('state=open');
    expect(serialized).not.toContain('per_page');
    expect(serialized).not.toContain('ghs_sensitive_token');
    expect(serialized).not.toContain(restToken);
    expect(Object.keys(lines[0]).sort()).toEqual([
      'caller',
      'duration_ms',
      'egress_request_id',
      'environment',
      'event',
      'host',
      'method',
      'org',
      'status',
    ]);
  });
});
