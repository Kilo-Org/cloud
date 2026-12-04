import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { version } from 'uuid';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import type { User } from '@kilocode/db/schema';
import {
  getExaMonthlyUsage,
  getExaFreeAllowanceMicrodollars,
  recordExaUsage,
} from '@/lib/exa-usage';
import {
  EXA_MONTHLY_ALLOWANCE_MICRODOLLARS,
  ORGANIZATION_ID_HEADER,
} from '@kilocode/web-shared/lib/constants';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { captureException } from '@sentry/nextjs';
import { KILO_GATEWAY_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  KILO_API_BEARER_ACCEPT_ENV,
  KILO_API_UTS_SCOPES,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import {
  EXA_MAX_COST_MICRODOLLARS_PER_CALL,
  EXA_USAGE_TYPE_MAX_LENGTH,
  ExaUsageRecordSchema,
} from '@kilocode/usage-contracts';
import { ExaCostAbovePerCallMaximumError } from '@/lib/exa-usage-record';
import { POST as postExaRequest } from './route';

// Capture promises scheduled via next/server `after` so tests can await them.
let afterCallbacks: (() => Promise<void>)[] = [];

jest.mock('next/server', () => {
  return {
    ...(jest.requireActual('next/server') as Record<string, unknown>),
    after: (fn: () => Promise<void>) => {
      afterCallbacks.push(fn);
    },
  };
});

async function flushAfterCallbacks() {
  for (const fn of afterCallbacks) {
    await fn();
  }
  afterCallbacks = [];
}

const INGEST_USAGE_URL = 'https://ingest.synthetic.invalid/usage';
const INGEST_EXA_USAGE_URL = 'https://ingest.synthetic.invalid/exa-usage';
const PUBLISH_SECRET = 'synthetic-publish-secret';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  USAGE_INGEST_URL: undefined,
}));

const config = jest.requireMock<{
  USAGE_INGEST_URL: string | undefined;
}>('@kilocode/web-shared/lib/config.server');

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@/lib/exa-usage');
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage');
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetExaMonthlyUsage = jest.mocked(getExaMonthlyUsage);
const mockedGetExaFreeAllowanceMicrodollars = jest.mocked(getExaFreeAllowanceMicrodollars);
const mockedRecordExaUsage = jest.mocked(recordExaUsage);
const mockedGetBalanceAndOrgSettings = jest.mocked(getBalanceAndOrgSettings);
const mockedCaptureException = jest.mocked(captureException);
const mockedFetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
const originalFetch = globalThis.fetch;
const UPSTREAM_MARKER = 'synthetic-exa-provider-detail';

function makeRequest(
  path: string,
  body: unknown = { query: 'test' },
  headers: Record<string, string> = {}
) {
  return new Request(`http://localhost:3000/api/exa${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function setUserAuth(id = 'user-123', organizationId?: string) {
  mockedGetUserFromAuth.mockResolvedValue({
    user: { id } as User,
    authFailedResponse: null,
    organizationId,
  });
}

function makeUpstreamResponse(body: unknown, headers?: Record<string, string>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** The `at+jwt` EdDSA header that selects the UTS bearer family; `payload` need not be a JWT. */
function utsBearerToken(
  payload = JSON.stringify({ scope: KILO_API_UTS_SCOPES.exaSearch })
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt' })).toString('base64url');
  return `${header}.${Buffer.from(payload).toString('base64url')}.signature`;
}

function legacyBearerToken(): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  return `${header}.e30.signature`;
}

describe('POST /api/exa/[...path]', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    afterCallbacks = [];
    globalThis.fetch = mockedFetch;
    config.USAGE_INGEST_URL = undefined;
    jest.replaceProperty(process, 'env', {
      ...process.env,
      EXA_API_KEY: 'test-exa-key',
      USAGE_INGEST_PUBLISH_SECRET: undefined,
      USAGE_PUBLISHER_AUTH: 'legacy',
    });
    // Default: user is within free tier, no existing row
    mockedGetExaMonthlyUsage.mockResolvedValue({ usage: 0, freeAllowance: null });
    mockedGetExaFreeAllowanceMicrodollars.mockReturnValue(EXA_MONTHLY_ALLOWANCE_MICRODOLLARS);
    mockedRecordExaUsage.mockResolvedValue('recorded');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  describe('authentication', () => {
    it('returns auth failure response when not authenticated', async () => {
      const authFailedResponse = NextResponse.json(failureResult('Unauthorized'), { status: 401 });
      mockedGetUserFromAuth.mockResolvedValue({
        user: null,
        authFailedResponse,
      });

      const { POST } = await import('./route');
      const response = await POST(makeRequest('/search') as never);

      expect(response).toBe(authFailedResponse);
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
        adminOnly: false,
        expectedAudience: KILO_GATEWAY_AUDIENCE,
      });
    });

    it('admits a UTS bearer with kilo-api:exa.search and reaches Exa', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

      const response = await postExaRequest(
        makeRequest(
          '/search',
          { query: 'test' },
          {
            Authorization: `Bearer ${utsBearerToken()}`,
          }
        ) as never
      );

      expect(response.status).toBe(200);
      expect(mockedGetUserFromAuth).toHaveBeenCalledWith(
        expect.objectContaining({
          adminOnly: false,
          uts: expect.objectContaining({ scope: KILO_API_UTS_SCOPES.exaSearch }),
        })
      );
      expect(mockedFetch).toHaveBeenCalledWith('https://api.exa.ai/search', expect.any(Object));
    });

    it('returns the UTS refusal when the bearer lacks kilo-api:exa.search', async () => {
      const authFailedResponse = NextResponse.json(failureResult('insufficient_scope'), {
        status: 403,
      });
      mockedGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse });

      const response = await postExaRequest(
        makeRequest(
          '/search',
          { query: 'test' },
          {
            Authorization: `Bearer ${utsBearerToken()}`,
          }
        ) as never
      );

      expect(response).toBe(authFailedResponse);
      expect(response.status).toBe(403);
      expect(mockedFetch).not.toHaveBeenCalled();
    });

    it.each([
      ['a legacy bearer', { Authorization: `Bearer ${legacyBearerToken()}` }],
      ['a session cookie', { cookie: 'next-auth.session-token=synthetic' }],
    ])('keeps the legacy admission for %s', async (_label, headers) => {
      setUserAuth();
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

      const response = await postExaRequest(
        makeRequest('/search', { query: 'test' }, headers) as never
      );

      expect(response.status).toBe(200);
      expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
        adminOnly: false,
        expectedAudience: KILO_GATEWAY_AUDIENCE,
      });
    });

    it.each([
      ['legacy-and-uts', { singleLegacyAudience: true }],
      ['legacy-and-uts-additive', {}],
    ])('selects the legacy audience policy in %s mode', async (mode, audiencePolicy) => {
      process.env[KILO_API_BEARER_ACCEPT_ENV] = mode;
      const authFailedResponse = NextResponse.json(failureResult('Unauthorized'), { status: 401 });
      mockedGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse });

      const response = await postExaRequest(
        makeRequest('/search', { query: 'test' }, { Authorization: 'Bearer synthetic' }) as never
      );

      expect(response).toBe(authFailedResponse);
      expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
        adminOnly: false,
        expectedAudience: KILO_GATEWAY_AUDIENCE,
        ...audiencePolicy,
      });
    });

    it('routes a bearer to the UTS gate while the mode refuses the legacy family', async () => {
      process.env[KILO_API_BEARER_ACCEPT_ENV] = 'uts-only';
      setUserAuth();
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

      await postExaRequest(
        makeRequest(
          '/search',
          { query: 'test' },
          {
            Authorization: `Bearer ${legacyBearerToken()}`,
          }
        ) as never
      );

      expect(mockedGetUserFromAuth).toHaveBeenCalledWith(
        expect.objectContaining({
          adminOnly: false,
          uts: expect.objectContaining({ scope: KILO_API_UTS_SCOPES.exaSearch }),
        })
      );
    });

    it('sends a malformed UTS bearer to the gate in additive mode, never the gateway audience', async () => {
      process.env[KILO_API_BEARER_ACCEPT_ENV] = 'legacy-and-uts-additive';
      const authFailedResponse = NextResponse.json(failureResult('invalid_token'), {
        status: 401,
      });
      mockedGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse });

      const response = await postExaRequest(
        makeRequest(
          '/search',
          { query: 'test' },
          {
            Authorization: `Bearer ${utsBearerToken('not-a-jwt-payload')}`,
          }
        ) as never
      );

      expect(response).toBe(authFailedResponse);
      expect(mockedGetUserFromAuth).toHaveBeenCalledWith(
        expect.objectContaining({
          adminOnly: false,
          uts: expect.objectContaining({ scope: KILO_API_UTS_SCOPES.exaSearch }),
        })
      );
      expect(mockedGetUserFromAuth).not.toHaveBeenCalledWith(
        expect.objectContaining({ expectedAudience: KILO_GATEWAY_AUDIENCE })
      );
    });

    it.each(['/contents', '/findSimilar', '/answer', '/context'])(
      '%s keeps the legacy admission for a UTS bearer',
      async path => {
        setUserAuth();
        mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

        const response = await postExaRequest(
          makeRequest(
            path,
            { query: 'test' },
            {
              Authorization: `Bearer ${utsBearerToken()}`,
            }
          ) as never
        );

        expect(response.status).toBe(200);
        expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
          adminOnly: false,
          expectedAudience: KILO_GATEWAY_AUDIENCE,
        });
      }
    );

    describe('organization selection for a UTS bearer', () => {
      function utsWithOrganization(organizationId: string): Request {
        return makeRequest(
          '/search',
          { query: 'test' },
          {
            Authorization: `Bearer ${utsBearerToken()}`,
            [ORGANIZATION_ID_HEADER]: organizationId,
          }
        ) as never;
      }

      it('checks membership with the verified subject and bills the organization', async () => {
        const user = await insertTestUser();
        const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
        setUserAuth(user.id);
        mockedGetExaMonthlyUsage.mockResolvedValue({
          usage: EXA_MONTHLY_ALLOWANCE_MICRODOLLARS,
          freeAllowance: null,
        });
        mockedGetBalanceAndOrgSettings.mockResolvedValue({ balance: 5.0 });
        mockedFetch.mockResolvedValue(
          makeUpstreamResponse({ results: [], costDollars: { total: 0.01 } })
        );

        const response = await postExaRequest(utsWithOrganization(organization.id) as never);

        expect(response.status).toBe(200);
        const [[authOptions]] = mockedGetUserFromAuth.mock.calls;
        expect(authOptions.uts).toEqual(
          expect.objectContaining({ scope: KILO_API_UTS_SCOPES.exaSearch })
        );
        expect(authOptions.requestHeaders?.get(ORGANIZATION_ID_HEADER)).toBeNull();
        expect(mockedGetBalanceAndOrgSettings).toHaveBeenCalledWith(
          organization.id,
          expect.objectContaining({ id: user.id }),
          expect.anything(),
          'usage'
        );
        await flushAfterCallbacks();
        expect(mockedRecordExaUsage).toHaveBeenCalledWith(
          expect.objectContaining({ organizationId: organization.id }),
          expect.anything()
        );
      });

      it('refuses a non-member before Exa is called or usage is metered', async () => {
        setUserAuth();

        const response = await postExaRequest(utsWithOrganization(crypto.randomUUID()) as never);

        expect(response.status).toBe(403);
        expect(mockedFetch).not.toHaveBeenCalled();
        expect(mockedGetExaMonthlyUsage).not.toHaveBeenCalled();
        expect(mockedRecordExaUsage).not.toHaveBeenCalled();
      });

      it('refuses a malformed organization id with 400', async () => {
        setUserAuth();

        const response = await postExaRequest(utsWithOrganization('not-a-uuid') as never);

        expect(response.status).toBe(400);
        expect(mockedFetch).not.toHaveBeenCalled();
      });

      it('leaves a personal UTS request without an organization', async () => {
        setUserAuth();
        mockedGetExaMonthlyUsage.mockResolvedValue({
          usage: EXA_MONTHLY_ALLOWANCE_MICRODOLLARS,
          freeAllowance: null,
        });
        mockedGetBalanceAndOrgSettings.mockResolvedValue({ balance: 5.0 });
        mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

        await postExaRequest(
          makeRequest(
            '/search',
            { query: 'test' },
            {
              Authorization: `Bearer ${utsBearerToken()}`,
            }
          ) as never
        );

        expect(mockedGetBalanceAndOrgSettings).toHaveBeenCalledWith(
          undefined,
          expect.objectContaining({ id: 'user-123' }),
          expect.anything(),
          'usage'
        );
      });
    });
  });

  describe('path validation', () => {
    it.each(['/search', '/contents', '/findSimilar', '/answer', '/context'])(
      'allows %s',
      async path => {
        setUserAuth();
        mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

        const { POST } = await import('./route');
        const response = await POST(makeRequest(path) as never);

        expect(response.status).toBe(200);
        expect(mockedFetch).toHaveBeenCalledWith(`https://api.exa.ai${path}`, expect.any(Object));
      }
    );

    it('rejects disallowed paths with 400', async () => {
      setUserAuth();

      const { POST } = await import('./route');
      const response = await POST(makeRequest('/badpath') as never);

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toContain('Invalid path');
      expect(mockedFetch).not.toHaveBeenCalled();
    });
  });

  describe('streaming disabled', () => {
    it('strips the stream property from the request body', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

      const { POST } = await import('./route');
      await POST(makeRequest('/search', { query: 'test', stream: true }) as never);

      const sentBody = JSON.parse(mockedFetch.mock.calls[0][1]?.body as string);
      expect(sentBody).toEqual({ query: 'test' });
      expect(sentBody).not.toHaveProperty('stream');
    });
  });

  describe('request body validation', () => {
    it('keeps a function duration that covers the direct write and the queue fallback', async () => {
      const { maxDuration } = await import('./route');
      expect(maxDuration).toBe(300);
    });

    it.each([
      ['null', null],
      ['an array', []],
      ['a string', 'query=test'],
      ['a number', 1],
      ['a boolean', true],
    ])('rejects %s with 400 before calling Exa', async (_label, body) => {
      setUserAuth();

      const { POST } = await import('./route');
      const response = await POST(makeRequest('/search', body) as never);

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'Invalid request body' });
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
    });

    it('rejects malformed JSON with 400 before calling Exa', async () => {
      setUserAuth();

      const { POST } = await import('./route');
      const request = new Request('http://localhost:3000/api/exa/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{',
      });
      const response = await POST(request as never);

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'Invalid JSON body' });
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
    });

    it('propagates a body read failure that is not a JSON parse error', async () => {
      setUserAuth();

      const { POST } = await import('./route');
      const request = makeRequest('/search', { query: 'test' });
      request.text = () => Promise.reject(new TypeError('body stream failed'));

      await expect(POST(request as never)).rejects.toThrow('body stream failed');
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
    });
  });

  describe('request signal propagation', () => {
    it('passes request.signal to upstream fetch', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

      const { POST } = await import('./route');
      const request = makeRequest('/search');
      await POST(request as never);

      expect(mockedFetch).toHaveBeenCalledWith(
        'https://api.exa.ai/search',
        expect.objectContaining({
          signal: request.signal,
        })
      );
    });
  });

  describe('response headers', () => {
    it('sets Content-Encoding: identity to prevent Vercel compression issues', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

      const { POST } = await import('./route');
      const response = await POST(makeRequest('/search') as never);

      expect(response.headers.get('Content-Encoding')).toBe('identity');
    });

    it('does not leak upstream headers beyond the safe set', async () => {
      setUserAuth();
      const upstream = new Response(JSON.stringify({ results: [] }), {
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'should-not-leak',
          server: 'exa-internal',
        },
      });
      mockedFetch.mockResolvedValue(upstream);

      const { POST } = await import('./route');
      const response = await POST(makeRequest('/search') as never);

      expect(response.headers.get('x-api-key')).toBeNull();
      expect(response.headers.get('server')).toBeNull();
    });
  });

  describe('upstream request', () => {
    it('reads the current legacy API key for each request', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

      await postExaRequest(makeRequest('/search') as never);

      expect(mockedFetch).toHaveBeenCalledWith(
        'https://api.exa.ai/search',
        expect.objectContaining({
          method: 'POST',
          headers: new Headers({
            'Content-Type': 'application/json',
            'x-api-key': 'test-exa-key',
          }),
        })
      );

      process.env.EXA_API_KEY = 'rotated-exa-key';
      await postExaRequest(makeRequest('/search') as never);
      expect(mockedFetch.mock.calls[1][1]?.headers).toEqual(
        new Headers({ 'Content-Type': 'application/json', 'x-api-key': 'rotated-exa-key' })
      );
    });

    it('retains the configuration error when the legacy API key is absent', async () => {
      setUserAuth();
      delete process.env.EXA_API_KEY;

      const response = await postExaRequest(makeRequest('/search') as never);

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: 'Internal Server Error' });
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(mockedCaptureException).toHaveBeenCalledWith(
        new Error('EXA_API_KEY is not configured')
      );
    });

    it('rejects a malformed selected key without exposing provider credentials', async () => {
      setUserAuth();
      const previous = globalThis.__kilocodeServerSecretRead;
      installServerSecretRead(
        Object.assign(async () => 'malformed\r\nfixture-key', {
          fromSts: (name: string) => name === 'EXA_API_KEY',
        })
      );
      try {
        const { POST } = await import('./route');
        const response = await POST(makeRequest('/search') as never);
        expect(response.status).toBe(500);
        expect(mockedFetch).not.toHaveBeenCalled();
        expect(mockedCaptureException).toHaveBeenCalledWith(
          new Error('Exa authorization header is invalid')
        );
      } finally {
        globalThis.__kilocodeServerSecretRead = previous;
      }
    });

    it.each(['', ' \t'])('rejects a blank selected key (%j) without falling back', async key => {
      setUserAuth();
      const previous = globalThis.__kilocodeServerSecretRead;
      installServerSecretRead(
        Object.assign(async () => key, { fromSts: (name: string) => name === 'EXA_API_KEY' })
      );
      try {
        const response = await postExaRequest(makeRequest('/search') as never);

        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toEqual({ error: 'Internal Server Error' });
        expect(mockedFetch).not.toHaveBeenCalled();
        expect(mockedCaptureException).toHaveBeenCalledWith(new Error('Exa API key read failed'));
      } finally {
        globalThis.__kilocodeServerSecretRead = previous;
      }
    });

    it.each([401, 402, 403, 429, 503])(
      'keeps upstream status %s without provider details',
      async status => {
        setUserAuth();
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
        const upstream = new Response(
          JSON.stringify({ error: UPSTREAM_MARKER, costDollars: { total: 1 } }),
          {
            status,
            statusText: UPSTREAM_MARKER,
            headers: { 'content-type': 'application/json', 'request-id': UPSTREAM_MARKER },
          }
        );
        mockedFetch.mockResolvedValue(upstream);

        try {
          const response = await postExaRequest(makeRequest('/search') as never);

          expect(response.status).toBe(status);
          expect(response.statusText).not.toContain(UPSTREAM_MARKER);
          expect(response.headers.get('request-id')).toBeNull();
          await expect(response.json()).resolves.toEqual({ error: 'Exa upstream request failed' });
          expect(consoleError.mock.calls).toEqual([
            [`[exa] upstream error: status=${status} user=user-123 path=/search`],
          ]);
          expect(afterCallbacks).toHaveLength(0);
          expect(mockedCaptureException).not.toHaveBeenCalled();
        } finally {
          consoleError.mockRestore();
        }
      }
    );

    it('replaces provider transport errors with a fixed 502 and fixed Sentry diagnostic', async () => {
      setUserAuth();
      mockedFetch.mockRejectedValue(
        new TypeError(UPSTREAM_MARKER, { cause: new Error(UPSTREAM_MARKER) })
      );

      const response = await postExaRequest(makeRequest('/search') as never);

      expect(response.status).toBe(502);
      await expect(response.json()).resolves.toEqual({ error: 'Exa upstream unavailable' });
      expect(afterCallbacks).toHaveLength(0);
      expect(mockedCaptureException.mock.calls).toEqual([
        [new Error('Exa upstream request could not be completed')],
      ]);
      expect(mockedCaptureException.mock.calls[0][0]).not.toHaveProperty('cause');
    });
  });

  describe('monthly allowance', () => {
    it('allows request when under the free tier', async () => {
      setUserAuth();
      mockedGetExaMonthlyUsage.mockResolvedValue({ usage: 5_000_000, freeAllowance: 10_000_000 });
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

      const { POST } = await import('./route');
      const response = await POST(makeRequest('/search') as never);

      expect(response.status).toBe(200);
      expect(mockedGetBalanceAndOrgSettings).not.toHaveBeenCalled();
    });

    it('checks balance when free tier is exhausted', async () => {
      setUserAuth();
      mockedGetExaMonthlyUsage.mockResolvedValue({ usage: 10_000_000, freeAllowance: 10_000_000 });
      mockedGetBalanceAndOrgSettings.mockResolvedValue({ balance: 5.0 });
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

      const { POST } = await import('./route');
      const response = await POST(makeRequest('/search') as never);

      expect(response.status).toBe(200);
      expect(mockedGetBalanceAndOrgSettings).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ id: 'user-123' }),
        expect.anything(),
        'usage'
      );
    });

    it('returns 402 when free tier is exhausted and no balance', async () => {
      setUserAuth();
      mockedGetExaMonthlyUsage.mockResolvedValue({ usage: 10_000_000, freeAllowance: 10_000_000 });
      mockedGetBalanceAndOrgSettings.mockResolvedValue({ balance: 0 });

      const { POST } = await import('./route');
      const response = await POST(makeRequest('/search') as never);

      expect(response.status).toBe(402);
      const body = await response.json();
      expect(body.error).toContain('free allowance exhausted');
      expect(mockedFetch).not.toHaveBeenCalled();
    });

    it('passes organizationId from auth/header to balance check', async () => {
      const orgId = 'org-456';
      setUserAuth('user-123', orgId);
      mockedGetExaMonthlyUsage.mockResolvedValue({ usage: 10_000_000, freeAllowance: 10_000_000 });
      mockedGetBalanceAndOrgSettings.mockResolvedValue({ balance: 10.0 });
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

      const { POST } = await import('./route');
      await POST(
        makeRequest('/search', { query: 'test' }, { 'X-KiloCode-OrganizationId': orgId }) as never
      );

      expect(mockedGetBalanceAndOrgSettings).toHaveBeenCalledWith(
        orgId,
        expect.objectContaining({ id: 'user-123' }),
        expect.anything(),
        'usage'
      );
    });
  });

  describe('cost recording', () => {
    it('records cost from response via after callback (free tier)', async () => {
      setUserAuth();
      mockedGetExaMonthlyUsage.mockResolvedValue({ usage: 0, freeAllowance: null });
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0.007 } })
      );

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await flushAfterCallbacks();

      expect(mockedRecordExaUsage.mock.calls).toStrictEqual([
        [
          {
            id: expect.any(String),
            occurredAt: expect.any(String),
            userId: 'user-123',
            organizationId: null,
            path: '/search',
            costMicrodollars: 7000,
            chargedToBalance: false,
            freeAllowanceMicrodollars: EXA_MONTHLY_ALLOWANCE_MICRODOLLARS,
          },
          { deadlineMs: expect.any(Number) },
        ],
      ]);
    });

    it('passes the same usage id and occurredAt to recordExaUsage', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0.007 } })
      );
      const occurredAt = new Date('2026-11-06T12:00:00.000Z');
      jest.useFakeTimers({ now: occurredAt, doNotFake: ['nextTick'] });

      try {
        const { POST } = await import('./route');
        await POST(makeRequest('/search') as never);
        await flushAfterCallbacks();

        expect(mockedRecordExaUsage).toHaveBeenCalledWith(
          expect.objectContaining({
            id: expect.any(String),
            occurredAt: occurredAt.toISOString(),
          }),
          expect.anything()
        );
        expect(version(mockedRecordExaUsage.mock.calls[0][0].id)).toBe(7);
      } finally {
        jest.useRealTimers();
      }
    });

    it('records cost with chargedToBalance when over free tier', async () => {
      setUserAuth();
      mockedGetExaMonthlyUsage.mockResolvedValue({ usage: 10_000_000, freeAllowance: 10_000_000 });
      mockedGetBalanceAndOrgSettings.mockResolvedValue({ balance: 5.0 });
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0.005 } })
      );

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await flushAfterCallbacks();

      expect(mockedRecordExaUsage.mock.calls).toStrictEqual([
        [
          {
            id: expect.any(String),
            occurredAt: expect.any(String),
            userId: 'user-123',
            organizationId: null,
            path: '/search',
            costMicrodollars: 5000,
            chargedToBalance: true,
            freeAllowanceMicrodollars: 10_000_000,
          },
          { deadlineMs: expect.any(Number) },
        ],
      ]);
    });

    it('includes organizationId in recorded usage', async () => {
      const orgId = 'org-456';
      setUserAuth('user-123', orgId);
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0.003 } })
      );

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await flushAfterCallbacks();

      expect(mockedRecordExaUsage).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: orgId }),
        expect.anything()
      );
    });

    it('does not record cost for upstream error responses', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(
        new Response(JSON.stringify({ error: 'bad request', costDollars: { total: 0.001 } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      );

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await flushAfterCallbacks();

      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
    });

    it('does not record cost when costDollars is missing', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [] }));

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await flushAfterCallbacks();

      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
    });

    it('does not record cost when costDollars is zero', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0 } })
      );

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await flushAfterCallbacks();

      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
    });

    it.each([
      ['nonnumeric', '0.007'],
      ['negative', -0.007],
      ['too small to represent in microdollars', 0.0000001],
      ['too large to represent safely in microdollars', 10_000_000_000],
    ])('captures and ignores %s costDollars totals', async (_description, total) => {
      setUserAuth();
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [], costDollars: { total } }));

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await expect(flushAfterCallbacks()).resolves.toBeUndefined();

      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    });

    it('captures and ignores non-finite costDollars totals', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(
        new Response('{"results":[],"costDollars":{"total":1e400}}', {
          headers: { 'content-type': 'application/json' },
        })
      );

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await expect(flushAfterCallbacks()).resolves.toBeUndefined();

      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    });

    it('records nothing for an upstream cost above the per-call maximum', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({
          results: [],
          costDollars: { total: (EXA_MAX_COST_MICRODOLLARS_PER_CALL + 1) / 1_000_000 },
        })
      );
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await expect(flushAfterCallbacks()).resolves.toBeUndefined();

      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
      expect(mockedCaptureException.mock.calls[0][0]).toBeInstanceOf(
        ExaCostAbovePerCallMaximumError
      );
      expect(mockedFetch).toHaveBeenCalledTimes(1);
      expect(consoleError.mock.calls[0][1]).toMatchObject({ stage: 'cost_above_max' });
      expect(mockedCaptureException).toHaveBeenCalledWith(
        expect.any(ExaCostAbovePerCallMaximumError),
        expect.objectContaining({
          tags: expect.objectContaining({ usage_failure_stage: 'cost_above_max' }),
        })
      );
    });

    it('passes featureId from header and type from body to recordExaUsage', async () => {
      setUserAuth();
      mockedGetExaMonthlyUsage.mockResolvedValue({ usage: 0, freeAllowance: null });
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0.007 } })
      );

      const { POST } = await import('./route');
      await POST(
        makeRequest(
          '/search',
          { query: 'test', type: 'deep' },
          { 'x-kilocode-feature': 'kiloclaw' }
        ) as never
      );
      await flushAfterCallbacks();

      expect(mockedRecordExaUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          featureId: 'kiloclaw',
          type: 'deep',
        }),
        expect.anything()
      );
    });

    it('ignores invalid feature header values', async () => {
      setUserAuth();
      mockedGetExaMonthlyUsage.mockResolvedValue({ usage: 0, freeAllowance: null });
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0.007 } })
      );

      const { POST } = await import('./route');
      await POST(
        makeRequest(
          '/search',
          { query: 'test', type: 'deep' },
          { 'x-kilocode-feature': 'not-a-real-feature' }
        ) as never
      );
      await flushAfterCallbacks();

      expect(mockedRecordExaUsage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'deep' }),
        expect.anything()
      );
      expect(mockedRecordExaUsage.mock.calls[0][0]).not.toHaveProperty('featureId');
    });

    it('omits a client type longer than the contract bound and still records the charge', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0.007 } })
      );

      const { POST } = await import('./route');
      await POST(
        makeRequest('/search', {
          query: 'test',
          type: 't'.repeat(EXA_USAGE_TYPE_MAX_LENGTH + 1),
        }) as never
      );
      await flushAfterCallbacks();

      expect(mockedRecordExaUsage).toHaveBeenCalledTimes(1);
      const record = mockedRecordExaUsage.mock.calls[0][0];
      expect(record).not.toHaveProperty('type');
      expect(record.costMicrodollars).toBe(7000);
      expect(ExaUsageRecordSchema.safeParse(record).success).toBe(true);
    });

    it('handles malformed upstream JSON without throwing or recording usage', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(
        new Response('not-json', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );

      const { POST } = await import('./route');
      const response = await POST(makeRequest('/search') as never);

      expect(response.status).toBe(200);
      await expect(flushAfterCallbacks()).resolves.toBeUndefined();
      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
    });
  });

  describe('usage failure logging', () => {
    let consoleError: jest.SpyInstance;

    beforeEach(() => {
      consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      consoleError.mockRestore();
    });

    it('reports a malformed success body without capturing its credential marker', async () => {
      setUserAuth();
      const marker = 'KEYMARK';
      mockedFetch.mockResolvedValue(
        new Response(marker, { status: 200, headers: { 'content-type': 'application/json' } })
      );

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await flushAfterCallbacks();

      expect(mockedCaptureException).toHaveBeenCalledWith(
        new Error('Exa usage cost parse failed'),
        expect.objectContaining({
          tags: expect.objectContaining({ usage_failure_stage: 'cost_parse' }),
        })
      );
      expect(mockedCaptureException.mock.calls[0]?.[0]).not.toHaveProperty('cause');
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain(marker);
      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
    });

    it('logs one bounded line and still reports to Sentry when the usage write fails', async () => {
      setUserAuth();
      const writeError = Object.assign(new Error('duplicate key'), {
        code: '23505',
        constraint: 'exa_usage_log_pkey',
        table: 'exa_usage_log',
      });
      mockedRecordExaUsage.mockRejectedValue(writeError);
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0.007 } })
      );

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await expect(flushAfterCallbacks()).resolves.toBeUndefined();

      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(
        '[exa] usage record failed; charge may be unrecorded',
        {
          exa_path: '/search',
          payer_kind: 'personal',
          charged_to_balance: false,
          cost_microdollars: 7000,
          stage: 'record_write',
          error: {
            type: 'database',
            code: '23505',
          },
          fallback: 'not_configured',
        }
      );
      expect(mockedFetch).toHaveBeenCalledTimes(1);
      expect(mockedRecordExaUsage).toHaveBeenCalledTimes(1);
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
      expect(mockedCaptureException).toHaveBeenCalledWith(writeError, expect.any(Object));
    });

    it('logs organization payer and balance charge for a failed write', async () => {
      const orgId = 'org-456';
      setUserAuth('user-123', orgId);
      mockedGetExaMonthlyUsage.mockResolvedValue({ usage: 10_000_000, freeAllowance: 10_000_000 });
      mockedGetBalanceAndOrgSettings.mockResolvedValue({ balance: 5.0 });
      mockedRecordExaUsage.mockRejectedValue(new Error('write failed'));
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0.005 } })
      );

      const { POST } = await import('./route');
      await POST(makeRequest('/contents') as never);
      await flushAfterCallbacks();

      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(
        '[exa] usage record failed; charge may be unrecorded',
        expect.objectContaining({
          exa_path: '/contents',
          payer_kind: 'organization',
          charged_to_balance: true,
          cost_microdollars: 5000,
          stage: 'record_write',
        })
      );
    });

    it.each([
      ['an unparseable', '0.007', 'validation'],
      ['a negative', -0.007, 'unknown'],
    ])('logs stage cost_parse when the cost is %s total', async (_label, total, type) => {
      setUserAuth();
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ results: [], costDollars: { total } }));

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await expect(flushAfterCallbacks()).resolves.toBeUndefined();

      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(
        '[exa] usage record failed; charge may be unrecorded',
        {
          exa_path: '/search',
          payer_kind: 'personal',
          charged_to_balance: false,
          stage: 'cost_parse',
          error: { type },
        }
      );
      expect(consoleError.mock.calls[0][1]).not.toHaveProperty('cost_microdollars');
      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    });

    it('emits no failure line when the usage write succeeds', async () => {
      setUserAuth();
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0.007 } })
      );

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await flushAfterCallbacks();

      expect(mockedRecordExaUsage).toHaveBeenCalledTimes(1);
      expect(consoleError).not.toHaveBeenCalled();
    });

    it('does not include request body or query text in the failure line', async () => {
      setUserAuth();
      mockedRecordExaUsage.mockRejectedValue(new Error('write failed'));
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0.007 } })
      );

      const { POST } = await import('./route');
      await POST(
        makeRequest('/search', { query: 'secret-query-text', type: 'secret-type' }) as never
      );
      await flushAfterCallbacks();

      expect(consoleError).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(consoleError.mock.calls[0]);
      expect(logged).not.toContain('secret-query-text');
      expect(logged).not.toContain('secret-type');
    });

    it('reports to Sentry before logging, so a throwing log sink cannot skip it', async () => {
      consoleError.mockImplementation(() => {
        throw new Error('log sink failed');
      });
      setUserAuth();
      mockedRecordExaUsage.mockRejectedValue(new Error('write failed'));
      mockedFetch.mockResolvedValue(
        makeUpstreamResponse({ results: [], costDollars: { total: 0.007 } })
      );

      const { POST } = await import('./route');
      await POST(makeRequest('/search') as never);
      await expect(flushAfterCallbacks()).rejects.toThrow('log sink failed');

      expect(mockedRecordExaUsage).toHaveBeenCalledTimes(1);
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    });
  });

  describe('usage queue fallback', () => {
    let consoleError: jest.SpyInstance;
    let consoleWarn: jest.SpyInstance;
    let ingestStatus: number;

    function fetchCallsTo(url: string) {
      return mockedFetch.mock.calls.filter(([input]) => String(input) === url);
    }

    function failureLine(): Record<string, unknown> {
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError.mock.calls[0][0]).toBe(
        '[exa] usage record failed; charge may be unrecorded'
      );
      return consoleError.mock.calls[0][1];
    }

    async function proxySearch() {
      const { POST } = await import('./route');
      await POST(makeRequest('/search', { query: 'secret-query-text' }) as never);
      await expect(flushAfterCallbacks()).resolves.toBeUndefined();
    }

    beforeEach(() => {
      config.USAGE_INGEST_URL = INGEST_USAGE_URL;
      process.env.USAGE_INGEST_PUBLISH_SECRET = PUBLISH_SECRET;
      ingestStatus = 202;
      consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
      consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      setUserAuth();
      mockedFetch.mockImplementation(async input => {
        if (String(input).startsWith('https://ingest.synthetic.invalid/')) {
          return new Response(null, { status: ingestStatus });
        }
        return makeUpstreamResponse({ results: [], costDollars: { total: 0.007 } });
      });
    });

    afterEach(() => {
      consoleError.mockRestore();
      consoleWarn.mockRestore();
      jest.restoreAllMocks();
    });

    it('keeps publishing after a failed direct write when the retired selector is false', async () => {
      Object.assign(config, { EXA_USAGE_QUEUE_FALLBACK_ENABLED: false });
      mockedRecordExaUsage.mockRejectedValue(new Error('write failed'));

      await proxySearch();

      expect(mockedRecordExaUsage).toHaveBeenCalledTimes(1);
      expect(fetchCallsTo(INGEST_EXA_USAGE_URL)).toHaveLength(1);
      expect(failureLine()).toMatchObject({ stage: 'record_write', fallback: 'queued' });
    });

    it('never publishes after a successful direct write', async () => {
      await proxySearch();

      expect(mockedRecordExaUsage).toHaveBeenCalledTimes(1);
      expect(mockedFetch).toHaveBeenCalledTimes(1);
      expect(fetchCallsTo(INGEST_EXA_USAGE_URL)).toHaveLength(0);
      expect(consoleError).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
    });

    it('publishes the identical record once after a failed direct write', async () => {
      const writeError = new Error('write failed');
      mockedRecordExaUsage.mockRejectedValue(writeError);

      await proxySearch();

      expect(mockedRecordExaUsage).toHaveBeenCalledTimes(1);
      const directRecord = mockedRecordExaUsage.mock.calls[0][0];
      expect(version(directRecord.id)).toBe(7);
      const publishes = fetchCallsTo(INGEST_EXA_USAGE_URL);
      expect(publishes).toHaveLength(1);
      const [, init] = publishes[0];
      expect(init).toMatchObject({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${PUBLISH_SECRET}`,
        },
      });
      expect(JSON.parse(String(init?.body))).toStrictEqual(directRecord);
      expect(ExaUsageRecordSchema.parse(JSON.parse(String(init?.body)))).toStrictEqual(
        directRecord
      );
      expect(failureLine()).toStrictEqual({
        exa_path: '/search',
        payer_kind: 'personal',
        charged_to_balance: false,
        cost_microdollars: 7000,
        stage: 'record_write',
        error: { type: 'unknown' },
        fallback: 'queued',
      });
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
      expect(mockedCaptureException).toHaveBeenCalledWith(writeError, expect.any(Object));
    });

    it('skips the direct write and publishes when only the publication reserve remains', async () => {
      let elapsed = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
      const { POST } = await import('./route');

      await POST(makeRequest('/search', { query: 'secret-query-text' }) as never);
      elapsed = 290_000;
      await flushAfterCallbacks();

      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
      expect(fetchCallsTo(INGEST_EXA_USAGE_URL)).toHaveLength(1);
      expect(failureLine()).toStrictEqual({
        exa_path: '/search',
        payer_kind: 'personal',
        charged_to_balance: false,
        cost_microdollars: 7000,
        stage: 'write_skipped',
        error: { type: 'unknown' },
        fallback: 'queued',
      });
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    });

    it('attempts the direct write when the publisher is unconfigured and only the reserve remains', async () => {
      config.USAGE_INGEST_URL = undefined;
      let elapsed = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
      mockedRecordExaUsage.mockResolvedValue('recorded');
      const { POST } = await import('./route');

      await POST(makeRequest('/search', { query: 'secret-query-text' }) as never);
      elapsed = 290_000;
      await flushAfterCallbacks();

      expect(mockedRecordExaUsage).toHaveBeenCalledTimes(1);
      expect(fetchCallsTo(INGEST_EXA_USAGE_URL)).toHaveLength(0);
      expect(consoleError).not.toHaveBeenCalled();
    });

    it('publishes when the direct write outlives its deadline', async () => {
      jest.useFakeTimers();
      try {
        let elapsed = 0;
        jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
        mockedRecordExaUsage.mockReturnValue(new Promise<'recorded'>(() => {}));
        const { POST } = await import('./route');

        await POST(makeRequest('/search', { query: 'secret-query-text' }) as never);
        elapsed = 200_000;
        const flushed = flushAfterCallbacks();
        await jest.advanceTimersByTimeAsync(55_000);
        await flushed;

        expect(mockedRecordExaUsage).toHaveBeenCalledTimes(1);
        expect(mockedRecordExaUsage).toHaveBeenCalledWith(expect.anything(), {
          deadlineMs: 55_000,
        });
        expect(fetchCallsTo(INGEST_EXA_USAGE_URL)).toHaveLength(1);
        expect(failureLine()).toMatchObject({ stage: 'record_write', fallback: 'queued' });
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([
      ['an unparseable', '0.007'],
      ['a negative', -0.007],
    ])('never publishes for %s cost total', async (_label, total) => {
      mockedFetch.mockImplementation(async () =>
        makeUpstreamResponse({ results: [], costDollars: { total } })
      );

      await proxySearch();

      expect(mockedRecordExaUsage).not.toHaveBeenCalled();
      expect(mockedFetch).toHaveBeenCalledTimes(1);
      const line = failureLine();
      expect(line.stage).toBe('cost_parse');
      expect(line).not.toHaveProperty('fallback');
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a missing secret', INGEST_USAGE_URL, undefined],
      ['a missing ingest URL', undefined, PUBLISH_SECRET],
      ['an ingest URL that is not the /usage path', INGEST_EXA_USAGE_URL, PUBLISH_SECRET],
      ['an ingest URL with a query', `${INGEST_USAGE_URL}?x=1`, PUBLISH_SECRET],
      ['a plain-HTTP ingest URL', 'http://ingest.synthetic.invalid/usage', PUBLISH_SECRET],
    ])('skips without a network call for %s', async (_label, url, secret) => {
      config.USAGE_INGEST_URL = url;
      process.env.USAGE_INGEST_PUBLISH_SECRET = secret;
      mockedRecordExaUsage.mockRejectedValue(new Error('write failed'));

      await proxySearch();

      expect(mockedFetch).toHaveBeenCalledTimes(1);
      expect(mockedRecordExaUsage).toHaveBeenCalledTimes(1);
      expect(failureLine()).toMatchObject({ stage: 'record_write', fallback: 'not_configured' });
      expect(consoleWarn).toHaveBeenCalledWith(
        'usage enqueue unavailable',
        expect.objectContaining({
          usageId: expect.any(String),
          usage_kind: 'exa_usage',
          reason: 'publisher_not_configured',
        })
      );
    });

    it('treats an ingress 400 as terminal and logs it', async () => {
      ingestStatus = 400;
      mockedRecordExaUsage.mockRejectedValue(new Error('write failed'));

      await proxySearch();

      expect(fetchCallsTo(INGEST_EXA_USAGE_URL)).toHaveLength(1);
      expect(mockedRecordExaUsage).toHaveBeenCalledTimes(1);
      expect(failureLine()).toMatchObject({
        stage: 'record_write',
        fallback: 'rejected',
        fallback_reason: 'http_400',
      });
    });

    it('logs a refused publish without writing directly again', async () => {
      ingestStatus = 403;
      mockedRecordExaUsage.mockRejectedValue(new Error('write failed'));

      await proxySearch();

      expect(fetchCallsTo(INGEST_EXA_USAGE_URL)).toHaveLength(1);
      expect(mockedRecordExaUsage).toHaveBeenCalledTimes(1);
      expect(failureLine()).toMatchObject({
        fallback: 'publish_failed',
        fallback_reason: 'http_403',
      });
    });

    it('logs only the error name when the publisher rejects unexpectedly', async () => {
      consoleWarn.mockImplementation(() => {
        throw new TypeError('warn sink failed with secret-detail');
      });
      delete process.env.USAGE_INGEST_PUBLISH_SECRET;
      mockedRecordExaUsage.mockRejectedValue(new Error('write failed'));

      await proxySearch();

      const line = failureLine();
      expect(line).toMatchObject({
        fallback: 'publish_failed',
        fallback_reason: 'unexpected_rejection',
        fallback_error_name: 'TypeError',
      });
      expect(JSON.stringify(line)).not.toContain('secret-detail');
    });

    it('keeps record values and secrets out of the failure line', async () => {
      mockedRecordExaUsage.mockRejectedValue(new Error('write failed'));

      await proxySearch();

      const logged = JSON.stringify(consoleError.mock.calls);
      expect(logged).not.toContain(mockedRecordExaUsage.mock.calls[0][0].id);
      expect(logged).not.toContain('user-123');
      expect(logged).not.toContain(PUBLISH_SECRET);
      expect(logged).not.toContain('secret-query-text');
    });
  });
});
