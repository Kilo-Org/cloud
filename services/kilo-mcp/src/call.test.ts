import { describe, expect, it, vi } from 'vitest';
import {
  CATALOG_BATCH_MAX_URL_BYTES,
  CATALOG_FETCH_TIMEOUT_MS,
  cappedSearchResults,
  callCatalogEndpoint,
  executeProtectedCall,
  fetchCatalogCall,
  fetchCatalogCallsBatch,
  forwardCatalogCall,
  MAX_CATALOG_RESPONSE_BYTES,
  MAX_RESULT_BYTES,
  requestProtectedCall,
  serializeWithCap,
  TRUNCATION_MARKER,
  utf8ByteLength,
} from './call';
import { ORGANIZATION_ID_HEADER } from './auth';
import {
  JsonRpcFailure,
  type Catalog,
  type ForwardedAuth,
  type OtpSubmitOutcome,
  type ProtectedRequestsApi,
  type SearchResult,
} from './types';

/** Inline test catalog (no committed fixture; tests never depend on catalog drift). */
const testCatalog: Catalog = {
  'organizations.list': {
    path: 'organizations.list',
    kind: 'query',
    summary: 'List the organizations the user belongs to.',
    inputSchema: {},
    tags: ['organizations'],
    searchBlob: 'organizations.list List the organizations the user belongs to. organizations list',
  },
  'cliSessions.search': {
    path: 'cliSessions.search',
    kind: 'query',
    summary: 'Search the user CLI sessions by keyword.',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    tags: ['clisessions'],
    searchBlob:
      'cliSessions.search Search the user CLI sessions by keyword. clisessions search query limit',
  },
  'reports.echo': {
    path: 'reports.echo',
    kind: 'query',
    summary: 'Echo a short string back.',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'string',
      minLength: 1,
      maxLength: 100,
    },
    tags: ['reports'],
    searchBlob: 'reports.echo Echo a short string back. reports echo string',
  },
  'previews.list': {
    path: 'previews.list',
    kind: 'query',
    summary: 'List preview services for a worktree or a cloud agent session.',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      anyOf: [
        {
          type: 'object',
          properties: { worktreeId: { type: 'string', minLength: 1 } },
          required: ['worktreeId'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: { cloudAgentSessionId: { type: 'string', minLength: 1 } },
          required: ['cloudAgentSessionId'],
          additionalProperties: false,
        },
      ],
    },
    tags: ['previews'],
    searchBlob: 'previews.list List preview services for a worktree or a cloud agent session.',
  },
  'admin.getMetrics': {
    path: 'admin.getMetrics',
    kind: 'query',
    summary: 'Get admin-only platform metrics.',
    inputSchema: {},
    tags: ['admin'],
    searchBlob: 'admin.getMetrics Get admin-only platform metrics. admin getmetrics metrics',
    admin: true,
  },
  'debug.getState': {
    path: 'debug.getState',
    kind: 'query',
    summary: 'Read the debug platform state.',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { verbose: { type: 'boolean' } },
      additionalProperties: false,
    },
    tags: ['debug'],
    searchBlob: 'debug.getState Read the debug platform state. debug getstate state',
    debug: true,
  },
  'debug.echoText': {
    path: 'debug.echoText',
    kind: 'query',
    summary: 'Echo a string back from the debug router.',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'string',
      minLength: 1,
      maxLength: 100,
    },
    tags: ['debug'],
    searchBlob: 'debug.echoText Echo a string back from the debug router. debug echotext string',
    debug: true,
  },
  'organizations.create': {
    path: 'organizations.create',
    kind: 'mutation',
    summary: 'Create an organization.',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { name: { type: 'string', minLength: 1 } },
      required: ['name'],
      additionalProperties: false,
    },
    tags: ['organizations'],
    searchBlob: 'organizations.create Create an organization. organizations create name',
  },
  'cliSessions.revokeAll': {
    path: 'cliSessions.revokeAll',
    kind: 'mutation',
    summary: 'Revoke every CLI session for the user.',
    inputSchema: {},
    tags: ['clisessions'],
    searchBlob: 'cliSessions.revokeAll Revoke every CLI session for the user. clisessions revoke',
  },
  // A void-returning mutation, like the real agentProfiles.bindToRepo: its tRPC
  // success body is `{"result":{}}` because JSON.stringify drops `undefined`.
  'agentProfiles.bindToRepo': {
    path: 'agentProfiles.bindToRepo',
    kind: 'mutation',
    summary: 'Bind an agent profile to a repository.',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        profileId: { type: 'string', minLength: 1 },
        repoFullName: { type: 'string', minLength: 1 },
      },
      required: ['profileId', 'repoFullName'],
      additionalProperties: false,
    },
    tags: ['agentprofiles'],
    searchBlob:
      'agentProfiles.bindToRepo Bind an agent profile to a repository. agentprofiles bind repo',
  },
};

const auth: ForwardedAuth = {
  authorization: 'Bearer tok_123',
  organizationId: 'org-uuid-1',
  kiloUserId: 'user-1',
  clientId: 'client-1',
};

/** The same grant after the OTP opt-in: eligible, enabled, with a connection id. */
const protectedAuth: ForwardedAuth = {
  ...auth,
  adminEnabled: true,
  adminEligible: true,
  sessionId: 'session-1',
};

const WEB_BASE_URL = 'https://app.kilo.ai';

function upstreamResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A fake pending-request store capturing what `call_protected` recorded. */
function fakeRequestsStore(options?: {
  id?: string;
  expiresAt?: string;
  peek?: 'pending' | 'gone';
  outcome?: OtpSubmitOutcome;
  throws?: boolean;
}): ProtectedRequestsApi & {
  created: Array<Parameters<ProtectedRequestsApi['createProtectedRequest']>[0]>;
} {
  const created: Array<Parameters<ProtectedRequestsApi['createProtectedRequest']>[0]> = [];
  return {
    created,
    async createProtectedRequest(input) {
      if (options?.throws) throw new Error('Durable Object storage unavailable: tok_123');
      created.push(input);
      return {
        id: options?.id ?? 'req-1',
        expiresAt: options?.expiresAt ?? '2026-09-16T00:05:00.000Z',
      };
    },
    async peekProtectedRequest() {
      return options?.peek === 'gone' ? { status: 'gone' } : { status: 'pending' };
    },
    async verifyOtpAndClaim() {
      return options?.outcome ?? { status: 'not_pending' };
    },
  };
}

/** The local-rejection message a guarded path carries when the grant did not opt in. */
const ADMIN_DENIED_MESSAGE =
  '"admin.getMetrics" is an admin or debug endpoint. Reconnect the Kilo MCP server and tick "Enable admin and debug actions" at sign-in to allow admin and debug actions.';

describe('callCatalogEndpoint', () => {
  it('rejects a path outside the catalog with a JSON-RPC error and NO upstream request', async () => {
    const fetchImpl = vi.fn();
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'secrets.deleteAll',
      input: undefined,
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).code).toBe(-32602);
    expect((error as Error).message).toMatch(/catalog/);
    expect((error as Error).message).toMatch(/search/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not resolve prototype keys as catalog paths', async () => {
    const fetchImpl = vi.fn();
    await expect(
      callCatalogEndpoint({
        catalog: testCatalog,
        path: '__proto__',
        input: undefined,
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl,
      })
    ).rejects.toBeInstanceOf(JsonRpcFailure);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects an admin path locally when the grant did not opt in: the checkbox copy, no upstream', async () => {
    for (const authVariant of [{ ...auth, adminEnabled: false }, { ...auth }]) {
      const fetchImpl = vi.fn();
      const error = await callCatalogEndpoint({
        catalog: testCatalog,
        path: 'admin.getMetrics',
        input: undefined,
        auth: authVariant,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as JsonRpcFailure).code).toBe(-32602);
      expect((error as Error).message).toBe(ADMIN_DENIED_MESSAGE);
      expect((error as JsonRpcFailure).data).toEqual({ path: 'admin.getMetrics' });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('rejects an opted-in admin path locally too, pointing at call_protected, no upstream', async () => {
    for (const path of ['admin.getMetrics', 'debug.getState']) {
      const fetchImpl = vi.fn();
      const error = await callCatalogEndpoint({
        catalog: testCatalog,
        path,
        input: undefined,
        auth: protectedAuth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as JsonRpcFailure).code).toBe(-32602);
      expect((error as Error).message).toBe(
        `"${path}" is an admin or debug endpoint. Use the call_protected tool, then submit_otp with the code from your authenticator app, to run it.`
      );
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('lists schema violations and skips the upstream when input is invalid', async () => {
    const fetchImpl = vi.fn();
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'cliSessions.search',
      input: { query: '', limit: 999 },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).code).toBe(-32602);
    const violations = (error as JsonRpcFailure).data?.['violations'] as string[];
    expect(violations.join('; ')).toContain('minLength');
    expect(violations.join('; ')).toContain('maximum');
    const schemaLocations = (error as JsonRpcFailure).data?.['schemaLocations'] as string[];
    expect(schemaLocations).toEqual(
      expect.arrayContaining(['#/properties/query/minLength', '#/properties/limit/maximum'])
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('derives schemaLocations only from static schema pointers, never caller-controlled keys', async () => {
    const strictCatalog: Catalog = {
      'teams.create': {
        path: 'teams.create',
        kind: 'mutation',
        summary: 'Create a team.',
        inputSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: { name: { type: 'string', minLength: 1 } },
          required: ['name'],
          additionalProperties: false,
        },
        tags: ['teams'],
        searchBlob: 'teams.create Create a team.',
      },
    };
    const fetchImpl = vi.fn();
    const error = await callCatalogEndpoint({
      catalog: strictCatalog,
      path: 'teams.create',
      input: {
        name: 'ok',
        type: 'collides-with-root-keyword',
        'alice@secret.example': 'leak-value',
      },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    const schemaLocations = (error as JsonRpcFailure).data?.['schemaLocations'] as string[];
    expect(schemaLocations).toEqual(['#/additionalProperties']);
    expect(JSON.stringify(schemaLocations)).not.toContain('alice@secret.example');
    expect(JSON.stringify(schemaLocations)).not.toContain('leak-value');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a missing input for a procedure with required fields before any request', async () => {
    const fetchImpl = vi.fn();
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'cliSessions.search',
      input: undefined,
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).message).toMatch(/input is required/);
    expect((error as JsonRpcFailure).data?.['schemaLocations']).toEqual(['#/required']);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('records #/noInput when input is passed to a procedure that takes no input', async () => {
    const fetchImpl = vi.fn();
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.list',
      input: { extra: true },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).data?.['schemaLocations']).toEqual(['#/noInput']);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('validates input without code generation, so calls work on Cloudflare Workers', async () => {
    // Workerd forbids `new Function` (code generation from strings), which is
    // exactly what AJV needs to compile a schema. The fresh schema object
    // bypasses the validator cache while the Function constructor is
    // unavailable; the fetch fake returns a plain object because stubbing
    // Function also breaks undici's Response constructor.
    const catalog: Catalog = {
      'cliSessions.search': {
        path: 'cliSessions.search',
        kind: 'query',
        summary: 'Search the user CLI sessions by keyword.',
        inputSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: { query: { type: 'string', minLength: 1 } },
          required: ['query'],
        },
        tags: ['clisessions'],
        searchBlob:
          'cliSessions.search Search the user CLI sessions by keyword. clisessions search query limit',
      },
    };
    vi.stubGlobal('Function', function () {
      throw new Error('code generation from strings is forbidden on Workerd');
    });
    try {
      const fetchImpl = vi.fn(async () => ({
        ok: true,
        json: async () => ({ result: { data: { sessions: [] } } }),
      }));
      const outcome = await callCatalogEndpoint({
        catalog,
        path: 'cliSessions.search',
        input: { query: 'deploy' },
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(outcome).toEqual({ text: '{"sessions":[]}', truncated: false });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('forwards a valid call as a GET to the tRPC endpoint with auth passthrough', async () => {
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: { sessions: [] } } }));
    const outcome = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'cliSessions.search',
      input: { query: 'deploy' },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome).toEqual({ text: '{"sessions":[]}', truncated: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.origin).toBe(WEB_BASE_URL);
    expect(parsed.pathname).toBe('/api/trpc/cliSessions.search');
    expect(parsed.searchParams.get('input')).toBe('{"query":"deploy"}');
    expect(init.method).toBe('GET');
    const headers = init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer tok_123');
    expect(headers['x-kilocode-organizationid']).toBe('org-uuid-1');
  });

  it.each([1, 93])(
    'returns complete, labelled mode savings for a %i-day window',
    async dayCount => {
      const path = 'autoRoutingAnalytics.getSavingsBreakdown';
      const catalog: Catalog = {
        [path]: {
          path,
          kind: 'query',
          summary: 'Savings breakdown',
          inputSchema: { type: 'object', properties: { splitBy: { type: 'string' } } },
          tags: [],
          searchBlob: '',
        },
      };
      const days = Array.from({ length: dayCount }, (_, i) => ({
        day: new Date(Date.UTC(2026, 8, i + 1)).toISOString().slice(0, 10),
        coveredHours: 24,
        expectedHours: 24,
        partial: false,
      }));
      const groups = [
        { label: 'Code', cells: [{ savingsMicrodollars: -10_000 }] },
        { label: 'custom-1 "\n世界', cells: [{ savingsMicrodollars: 30_000 }] },
      ];
      const totals = {
        cells: days.map(({ day }, i) => ({
          day,
          router: 'efficient',
          subtask: 'implementation/feature_development',
          savingsMicrodollars: i === 0 ? 20_000 : 0,
          cumulativeSavingsMicrodollars: 20_000,
        })),
      };
      const data = { days, groups, totals };
      const input = { splitBy: 'mode' };
      const outcome = await callCatalogEndpoint({
        catalog,
        path,
        input: dayCount === 1 ? JSON.stringify(input) : input,
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl: async () => upstreamResponse({ result: { data } }),
      });
      expect(outcome.truncated).toBe(false);
      expect(new TextEncoder().encode(outcome.text).length).toBeLessThanOrEqual(MAX_RESULT_BYTES);
      const expectedGroups = groups.map(({ label, cells }, i) => ({
        label: `custom-${i + 1}`,
        untrustedModeLabel: label,
        ...(dayCount === 1
          ? { cells }
          : { windowSavingsMicrodollars: cells[0].savingsMicrodollars }),
      }));
      expect(JSON.parse(outcome.text)).toEqual(
        dayCount === 1
          ? { days, groups: expectedGroups, totals }
          : {
              groups: expectedGroups,
              totals: { windowSavingsMicrodollars: 20_000 },
              shorterWindowHint: expect.stringContaining('shorter window'),
            }
      );
    }
  );

  it('keeps the usual cap for another query returning a savings-shaped result', async () => {
    const data = { days: Array(100).fill('2026-09-01'), groups: [], totals: { cells: [] } };
    const outcome = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.list',
      input: undefined,
      auth,
      webBaseUrl: WEB_BASE_URL,
      maxResultBytes: 512,
      fetchImpl: async () => upstreamResponse({ result: { data } }),
    });
    expect(outcome).toEqual(serializeWithCap(data, 512));
    expect(outcome.truncated).toBe(true);
  });

  it('sends ?input={} on GET when input is omitted for an optional-object query', async () => {
    const optionalObjectCatalog: Catalog = {
      'byok.list': {
        path: 'byok.list',
        kind: 'query',
        summary: 'List saved BYOK keys.',
        inputSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: {
            organizationId: { type: 'string', format: 'uuid' },
          },
        },
        tags: ['byok'],
        searchBlob: 'byok.list List saved BYOK keys.',
      },
    };
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: [] } }));
    const outcome = await callCatalogEndpoint({
      catalog: optionalObjectCatalog,
      path: 'byok.list',
      input: undefined,
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome).toEqual({ text: '[]', truncated: false });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/api/trpc/byok.list');
    expect(parsed.searchParams.get('input')).toBe('{}');
    expect(init.method).toBe('GET');
  });

  it('omits ?input on GET for a no-input query with an empty schema', async () => {
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: [] } }));
    const outcome = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.list',
      input: undefined,
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome).toEqual({ text: '[]', truncated: false });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/api/trpc/organizations.list');
    expect(parsed.searchParams.has('input')).toBe(false);
    expect(init.method).toBe('GET');
  });

  it('decodes a JSON-encoded object input against the published schema and forwards the object', async () => {
    // `call` publishes `input` with a description and no JSON Schema `type`
    // (the catalog row decides the shape), so some MCP clients send a
    // structured value as a JSON string. The schema still decides: the decoded
    // value reaches tRPC, never the encoding.
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: { sessions: [] } } }));
    const outcome = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'cliSessions.search',
      input: '{"query":"deploy"}',
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome).toEqual({ text: '{"sessions":[]}', truncated: false });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(new URL(url).searchParams.get('input')).toBe('{"query":"deploy"}');
  });

  it('decodes a JSON-encoded object for a mutation and posts the object as the body', async () => {
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: { id: 'org-new' } } }));
    const outcome = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.create',
      input: '{"name":"acme"}',
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome).toEqual({ text: '{"id":"org-new"}', truncated: false });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(url).searchParams.has('input')).toBe(false);
    expect(init.body).toBe('{"name":"acme"}');
  });

  it('forwards a legitimate string input untouched, even when it looks like JSON', async () => {
    // A string-schema row takes the string itself; decoding it would replace
    // the value the endpoint describes.
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: 'you sent it' } }));
    const outcome = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'reports.echo',
      input: '{"verbose":true}',
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome.text).toBe('"you sent it"');
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    // A query sends `JSON.stringify(input)`, so a string input rides the URL
    // quoted, never as the bare object JSON a decoded value would produce.
    expect(new URL(url).searchParams.get('input')).toBe(JSON.stringify('{"verbose":true}'));
  });

  it('decodes a JSON-encoded object for a composite (anyOf) schema too', async () => {
    // Catalog rows with more than one accepted shape publish anyOf/oneOf; the
    // decode is validation-driven, so it needs no schema-keyword walk.
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: [] } }));
    await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'previews.list',
      input: '{"cloudAgentSessionId":"workspace_1"}',
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(new URL(url).searchParams.get('input')).toBe('{"cloudAgentSessionId":"workspace_1"}');
  });

  it('still rejects a string that does not decode to a schema-valid value', async () => {
    for (const [path, input] of [
      ['cliSessions.search', 'not json'],
      // `null` is never forwarded: the call path reads it as "no input".
      ['cliSessions.search', 'null'],
      ['organizations.list', '{"query":"deploy"}'],
    ] as const) {
      const fetchImpl = vi.fn();
      const error = await callCatalogEndpoint({
        catalog: testCatalog,
        path,
        input,
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as JsonRpcFailure).code).toBe(-32602);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('reports the decoded object violations when a JSON string decodes to an invalid object', async () => {
    const fetchImpl = vi.fn();
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'cliSessions.search',
      input: '{"query":""}',
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).code).toBe(-32602);
    const violations = (error as JsonRpcFailure).data?.['violations'] as string[];
    // The violation names the field the decoded object got wrong, not the
    // string type the client happened to use.
    expect(violations.join('; ')).toContain('minLength');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('forwards a valid mutation as a POST with a JSON body, no input param, and the same headers as the GET case', async () => {
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: { id: 'org-new' } } }));
    const outcome = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.create',
      input: { name: 'acme' },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome).toEqual({ text: '{"id":"org-new"}', truncated: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.origin).toBe(WEB_BASE_URL);
    expect(parsed.pathname).toBe('/api/trpc/organizations.create');
    // tRPC accepts a mutation only on POST, so the input must not ride the URL.
    expect(parsed.searchParams.has('input')).toBe(false);
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['Accept']).toBe('application/json');
    expect(headers['Authorization']).toBe('Bearer tok_123');
    expect(headers['x-kilocode-organizationid']).toBe('org-uuid-1');
    expect(init.body).toBe('{"name":"acme"}');
  });

  it('posts {} for a no-input mutation (an empty body would be a 400)', async () => {
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: { revoked: 3 } } }));
    const outcome = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'cliSessions.revokeAll',
      input: undefined,
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome).toEqual({ text: '{"revoked":3}', truncated: false });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(url).searchParams.has('input')).toBe(false);
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{}');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });

  it('rejects schema-invalid mutation input before any request', async () => {
    const fetchImpl = vi.fn();
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.create',
      input: { name: '' },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).code).toBe(-32602);
    expect((error as Error).message).toContain('published schema');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('treats a void mutation result as success: {"result":{}} is not a missing body', async () => {
    // tRPC serializes a void procedure to `{"result":{}}` (JSON.stringify drops
    // the undefined `data` field), and the published bindToRepo/unbindRepo
    // mutations return nothing. Reporting an error after the write landed would
    // make an agent re-apply it.
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: {} }));
    const outcome = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'agentProfiles.bindToRepo',
      input: { profileId: 'prof-1', repoFullName: 'acme/widgets' },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome).toEqual({ text: 'null', truncated: false });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(url).searchParams.has('input')).toBe(false);
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"profileId":"prof-1","repoFullName":"acme/widgets"}');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });

  it('does not read a malformed result object as a successful void mutation', async () => {
    // Only the shapes tRPC emits are a success envelope: `{"result":{}}` for a
    // void procedure, or `{"result":{"data":…}}` for one with output. A 2xx body
    // like `{"result":{"nonsense":true}}` is neither, so the write's outcome is
    // unknown — reporting success would tell the agent a change it never made.
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { nonsense: true } }));
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'agentProfiles.bindToRepo',
      input: { profileId: 'prof-1', repoFullName: 'acme/widgets' },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).data).toMatchObject({
      path: 'agentProfiles.bindToRepo',
      ambiguous: true,
    });
    expect((error as Error).message).toContain('may or may not have been applied');
  });

  it('a mutation network failure is ambiguous, never a blind retry, and leaks no token', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed: https://tok_123@secret.invalid');
    });
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.create',
      input: { name: 'acme' },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).data).toMatchObject({ ambiguous: true });
    // Ambiguous is not retryable: the mutation may have landed.
    expect((error as JsonRpcFailure).data?.['retryable']).toBeUndefined();
    expect((error as Error).message).toContain('may or may not have been applied');
    expect((error as Error).message).toContain('check the current state');
    expect((error as Error).message).not.toContain('Retry the call');
    expect((error as Error).message).not.toContain('tok_123');
  });

  it('maps a mutation upstream 4xx to a JSON-RPC error preserving code and httpStatus, and a corrected retry succeeds', async () => {
    const fetchImpl = vi.fn(async () =>
      upstreamResponse(
        {
          error: {
            message: 'Organization name already taken',
            code: -32004,
            data: { code: 'CONFLICT', httpStatus: 409, path: 'organizations.create' },
          },
        },
        409
      )
    );
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.create',
      input: { name: 'acme' },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).message).toBe('Organization name already taken');
    expect((error as JsonRpcFailure).data).toMatchObject({
      trpcCode: 'CONFLICT',
      httpStatus: 409,
    });
    // The app answered, so the outcome is known: no ambiguity wording.
    expect((error as Error).message).not.toContain('may or may not');

    // a corrected retry succeeds
    const retryFetch = vi.fn(async () => upstreamResponse({ result: { data: { id: 'org-new' } } }));
    await expect(
      callCatalogEndpoint({
        catalog: testCatalog,
        path: 'organizations.create',
        input: { name: 'acme-2' },
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl: retryFetch,
      })
    ).resolves.toEqual({ text: '{"id":"org-new"}', truncated: false });
  });

  it('omits the input param for a no-input procedure called without input', async () => {
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: [{ id: 'org-1' }] } }));
    const outcome = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.list',
      input: undefined,
      auth: { authorization: 'Bearer tok_123', kiloUserId: 'user-1', clientId: 'client-1' },
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome.text).toBe('[{"id":"org-1"}]');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(url).searchParams.has('input')).toBe(false);
    const headers = init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer tok_123');
    expect('x-kilocode-organizationid' in headers).toBe(false);
  });

  it('rejects any input for a no-input procedure before any request', async () => {
    const fetchImpl = vi.fn();
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.list',
      input: { unexpected: true },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).code).toBe(-32602);
    expect((error as Error).message).toMatch(/takes no input/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('maps a tRPC error body to a JSON-RPC error preserving code and httpStatus (retryable)', async () => {
    const fetchImpl = vi.fn(async () =>
      upstreamResponse(
        {
          error: {
            message: 'No such organization',
            code: -32004,
            data: { code: 'NOT_FOUND', httpStatus: 404, path: 'organizations.list' },
          },
        },
        404
      )
    );
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.list',
      input: undefined,
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).message).toBe('No such organization');
    expect((error as JsonRpcFailure).data).toMatchObject({
      trpcCode: 'NOT_FOUND',
      httpStatus: 404,
    });
    // a corrected retry succeeds
    const retryFetch = vi.fn(async () => upstreamResponse({ result: { data: [] } }));
    await expect(
      callCatalogEndpoint({
        catalog: testCatalog,
        path: 'organizations.list',
        input: undefined,
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl: retryFetch,
      })
    ).resolves.toEqual({ text: '[]', truncated: false });
  });

  it('surfaces a network failure as a retryable JSON-RPC error without leaking the token', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed: https://tok_123@secret.invalid');
    });
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.list',
      input: undefined,
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).data).toMatchObject({ retryable: true });
    // A GET changed nothing, so a blind retry is safe and the message says so.
    expect((error as Error).message).toContain('Retry the call');
    expect((error as JsonRpcFailure).data?.['ambiguous']).toBeUndefined();
    expect((error as Error).message).not.toContain('tok_123');
  });

  it('rejects a non-byte response stream chunk as a retryable read failure', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue('not-bytes' as unknown as Uint8Array);
        controller.close();
      },
    });
    const fetchImpl = vi.fn(async () => new Response(body, { status: 200 }));
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.list',
      input: undefined,
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).data).toMatchObject({ retryable: true });
    expect((error as Error).message).toContain('Retry the call');
  });

  it('logs structured diagnostics and preserves the fetch error cause for query failures', async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    try {
      const thrown = new TypeError('fetch failed: https://tok_123@secret.invalid');
      Object.assign(thrown, {
        cause: Object.assign(new Error('connect tok_123'), { code: 'ECONNREFUSED' }),
      });
      const fetchImpl = vi.fn(async () => {
        throw thrown;
      });
      const controller = new AbortController();
      controller.abort();
      const trace = {
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
      };
      const error = await callCatalogEndpoint({
        catalog: testCatalog,
        path: 'organizations.list',
        input: undefined,
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl,
        signal: controller.signal,
        trace,
      }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as JsonRpcFailure).data).toMatchObject({
        path: 'organizations.list',
        retryable: true,
      });
      expect((error as Error).message).toContain('Retry the call');
      expect((error as Error).cause).toBe(thrown);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(logged[0]!)).toEqual({
        event: 'kilo_mcp.upstream_fetch.failed',
        path: 'organizations.list',
        kind: 'query',
        method: 'GET',
        aborted: true,
        errorName: 'TypeError',
        errorCode: 'ECONNREFUSED',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      });
      expect(logged[0]).not.toContain('tok_123');
      expect(logged[0]).not.toContain('secret.invalid');
    } finally {
      spy.mockRestore();
    }
  });

  it('logs bounded diagnostics and preserves non-Error causes for mutation failures', async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    try {
      const thrown = { code: 'TOK_123 secret', message: 'https://tok_123@secret.invalid' };
      const fetchImpl = vi.fn(async () => {
        throw thrown;
      });
      const error = await callCatalogEndpoint({
        catalog: testCatalog,
        path: 'organizations.create',
        input: { name: 'acme' },
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl,
      }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as JsonRpcFailure).data).toMatchObject({ ambiguous: true });
      expect((error as JsonRpcFailure).data?.['retryable']).toBeUndefined();
      expect((error as Error).cause).toBe(thrown);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(logged[0]!)).toEqual({
        event: 'kilo_mcp.upstream_fetch.failed',
        path: 'organizations.create',
        kind: 'mutation',
        method: 'POST',
        aborted: false,
        errorName: 'NonError',
      });
      expect(logged[0]).not.toContain('tok_123');
      expect(logged[0]).not.toContain('secret.invalid');
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects a 200 response without a tRPC result body', async () => {
    const fetchImpl = vi.fn(async () => upstreamResponse({ nonsense: true }));
    await expect(
      callCatalogEndpoint({
        catalog: testCatalog,
        path: 'organizations.list',
        input: undefined,
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl,
      })
    ).rejects.toThrow(/without a tRPC result body/);
  });

  it('rejects a 200 query response whose result object is not a tRPC envelope', async () => {
    // A `result` object with keys tRPC never emits is not a success body, so the
    // query must not be handed an arbitrary payload as if it were the data.
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { nonsense: true } }));
    await expect(
      callCatalogEndpoint({
        catalog: testCatalog,
        path: 'organizations.list',
        input: undefined,
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl,
      })
    ).rejects.toThrow(/without a tRPC result body/);
  });

  it('reports a mutation gateway 5xx with no tRPC error body as ambiguous, never a blind retry', async () => {
    // app.kilo.ai answers a function timeout with a non-tRPC 504
    // (FUNCTION_INVOCATION_TIMEOUT) or a 502 at the edge. The POST reached the
    // platform, so the write may have landed: the agent must check state, not
    // retry. The same holds for a JSON body that is not a tRPC error envelope.
    const bodies: Array<() => Response> = [
      () => new Response('bad gateway', { status: 502 }),
      () => new Response('An error occurred with your deployment', { status: 504 }),
      () => upstreamResponse({ error: 'FUNCTION_INVOCATION_TIMEOUT' }, 504),
    ];
    for (const makeResponse of bodies) {
      const fetchImpl = vi.fn(async () => makeResponse());
      const error = await callCatalogEndpoint({
        catalog: testCatalog,
        path: 'organizations.create',
        input: { name: 'acme' },
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as JsonRpcFailure).data).toMatchObject({
        path: 'organizations.create',
        ambiguous: true,
      });
      // Ambiguous is not retryable: the mutation may have applied.
      expect((error as JsonRpcFailure).data?.['retryable']).toBeUndefined();
      expect((error as Error).message).toContain('may or may not have been applied');
      expect((error as Error).message).toContain('check the current state');
      expect((error as JsonRpcFailure).data?.['httpStatus']).toBeUndefined();
    }
  });

  it('leaves a query gateway 5xx without a tRPC error body as an ordinary upstream error', async () => {
    // A GET changed nothing, so the retry guidance stays honest and non-ambiguous.
    const fetchImpl = vi.fn(async () => new Response('bad gateway', { status: 502 }));
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.list',
      input: undefined,
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as Error).message).toContain('failed with HTTP 502');
    expect((error as JsonRpcFailure).data?.['ambiguous']).toBeUndefined();
  });

  it('reports a mutation 5xx-class app-level tRPC error as ambiguous, never a blind retry', async () => {
    // tRPC raises a 5xx-class error AFTER the resolver returned — output
    // validation, a post-resolver middleware — so a committed write can still
    // come back as an error envelope. The app answered, but the outcome is
    // unknown: reporting a known failure here invites a duplicate write.
    for (const [status, code] of [
      [500, 'INTERNAL_SERVER_ERROR'],
      [501, 'NOT_IMPLEMENTED'],
    ] as const) {
      const fetchImpl = vi.fn(async () =>
        upstreamResponse(
          {
            error: {
              message: 'Output validation failed',
              code: -32603,
              data: { code, httpStatus: status, path: 'organizations.create' },
            },
          },
          status
        )
      );
      const error = await callCatalogEndpoint({
        catalog: testCatalog,
        path: 'organizations.create',
        input: { name: 'acme' },
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as JsonRpcFailure).data).toMatchObject({
        path: 'organizations.create',
        ambiguous: true,
        httpStatus: status,
      });
      // Ambiguous is not retryable, and the tRPC code must not read as a known
      // upstream failure either: the mutation may have applied.
      expect((error as JsonRpcFailure).data?.['retryable']).toBeUndefined();
      expect((error as JsonRpcFailure).data?.['trpcCode']).toBeUndefined();
      expect((error as Error).message).toContain('may or may not have been applied');
      expect((error as Error).message).toContain('check the current state');
      expect((error as Error).message).not.toContain('Retry the call');
    }
  });

  it('leaves a query 5xx-class app-level tRPC error as an ordinary upstream error', async () => {
    // Only a mutation can have landed: a GET changed nothing, so its ordinary
    // mapping (message, trpcCode, httpStatus) stays and no ambiguity wording
    // is added.
    const fetchImpl = vi.fn(async () =>
      upstreamResponse(
        {
          error: {
            message: 'Something went wrong',
            code: -32603,
            data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500, path: 'organizations.list' },
          },
        },
        500
      )
    );
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.list',
      input: undefined,
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).message).toBe('Something went wrong');
    expect((error as JsonRpcFailure).data).toMatchObject({
      trpcCode: 'INTERNAL_SERVER_ERROR',
      httpStatus: 500,
    });
    expect((error as JsonRpcFailure).data?.['ambiguous']).toBeUndefined();
    expect((error as Error).message).not.toContain('may or may not');
  });

  it('reports a mutation 2xx body it cannot read as ambiguous instead of a false failure', async () => {
    // A landed write whose success body cannot be parsed must not read as a
    // failure, or the agent re-applies the mutation.
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    }));
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.create',
      input: { name: 'acme' },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).data).toMatchObject({
      path: 'organizations.create',
      ambiguous: true,
    });
    expect((error as Error).message).toContain('may or may not have been applied');
    expect((error as Error).message).not.toContain('without a tRPC result body');
  });

  it('reports a mutation 2xx body without a tRPC result as ambiguous, not a false failure', async () => {
    const fetchImpl = vi.fn(async () => upstreamResponse({ nonsense: true }));
    const error = await callCatalogEndpoint({
      catalog: testCatalog,
      path: 'organizations.create',
      input: { name: 'acme' },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).data).toMatchObject({ ambiguous: true });
    expect((error as Error).message).toContain('may or may not have been applied');
  });

  it('reports a query 2xx body it cannot read as the existing missing-result error', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    }));
    await expect(
      callCatalogEndpoint({
        catalog: testCatalog,
        path: 'organizations.list',
        input: undefined,
        auth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    ).rejects.toThrow(/without a tRPC result body/);
  });
});

describe('forwardCatalogCall (the shared upstream path)', () => {
  it('sends personal request log filters in a POST body', async () => {
    const row = { ...testCatalog['organizations.list']!, path: 'requestLogs.list' };
    const input = { projectId: 'Team/PrivateRepo_% ' };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(upstreamResponse({ result: { data: [] } }));

    await expect(
      forwardCatalogCall({ row, input, auth, webBaseUrl: WEB_BASE_URL, fetchImpl })
    ).resolves.toEqual({ text: '[]', truncated: false });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      'https://app.kilo.ai/api/trpc/requestLogs.list',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(input) })
    );
  });

  it('sends request log filters in a POST body and keeps query failures retryable', async () => {
    const row = {
      ...testCatalog['organizations.list']!,
      path: 'organizations.requestLogs.list',
    };
    const input = { organizationId: auth.organizationId, projectId: 'Team/PrivateRepo_% ' };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(upstreamResponse({ result: { data: [] } }))
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    const options = { row, input, auth, webBaseUrl: WEB_BASE_URL, fetchImpl };

    await expect(forwardCatalogCall(options)).resolves.toEqual({ text: '[]', truncated: false });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      'https://app.kilo.ai/api/trpc/organizations.requestLogs.list',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(input) })
    );
    await expect(forwardCatalogCall(options)).rejects.toMatchObject({
      message: expect.stringContaining('Retry the call'),
      data: { retryable: true, path: row.path },
    });
  });

  it('is the one GET both tools run: urlencoded input, grant bearer, capped result', async () => {
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: { ok: true } } }));
    const outcome = await forwardCatalogCall({
      row: testCatalog['debug.getState']!,
      input: { verbose: true },
      auth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome).toEqual({ text: '{"ok":true}', truncated: false });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(url).toBe(
      'https://app.kilo.ai/api/trpc/debug.getState?input=%7B%22verbose%22%3Atrue%7D'
    );
  });
});

describe('requestProtectedCall', () => {
  it('rejects an unknown path with the shared unknown-path message and records nothing', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore();
    const error = await requestProtectedCall({
      catalog: testCatalog,
      path: 'secrets.deleteAll',
      input: undefined,
      auth: protectedAuth,
      requests,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).code).toBe(-32602);
    expect((error as Error).message).toMatch(/Unknown path/);
    expect(requests.created).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a non-guarded row and points at the call tool', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore();
    const error = await requestProtectedCall({
      catalog: testCatalog,
      path: 'organizations.list',
      input: undefined,
      auth: protectedAuth,
      requests,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).code).toBe(-32602);
    expect((error as Error).message).toBe(
      '"organizations.list" is not an admin or debug endpoint. Use the call tool for it.'
    );
    expect(requests.created).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a schema-invalid input for a guarded row and records nothing', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore();
    const error = await requestProtectedCall({
      catalog: testCatalog,
      path: 'debug.getState',
      input: { verbose: 'yes' },
      auth: protectedAuth,
      requests,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as Error).message).toContain('does not match the published schema');
    expect(requests.created).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('records an admin call with no input and returns otp_required with zero fetches', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore({
      id: 'req-42',
      expiresAt: '2026-09-16T00:05:00.000Z',
    });
    const outcome = await requestProtectedCall({
      catalog: testCatalog,
      path: 'admin.getMetrics',
      input: undefined,
      auth: protectedAuth,
      requests,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome.truncated).toBe(false);
    expect(outcome.structuredContent).toEqual(JSON.parse(outcome.text));
    expect(JSON.parse(outcome.text)).toEqual({
      status: 'otp_required',
      request_id: 'req-42',
      expires_at: '2026-09-16T00:05:00.000Z',
      message:
        'Approval required: ask the user to read the current code from their authenticator app, then call submit_otp with this request_id and that code. The request expires at 2026-09-16T00:05:00.000Z.',
    });
    expect(requests.created).toEqual([
      {
        sessionId: 'session-1',
        kiloUserId: 'user-1',
        clientId: 'client-1',
        path: 'admin.getMetrics',
        kind: 'admin',
        inputJson: null,
        nowIso: expect.any(String),
      },
    ]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('records a debug call as kind debug with the reviewed input', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore({ id: 'req-dbg' });
    const outcome = await requestProtectedCall({
      catalog: testCatalog,
      path: 'debug.getState',
      input: { verbose: true },
      auth: protectedAuth,
      requests,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(JSON.parse(outcome.text)).toMatchObject({
      status: 'otp_required',
      request_id: 'req-dbg',
    });
    expect(requests.created).toEqual([
      {
        sessionId: 'session-1',
        kiloUserId: 'user-1',
        clientId: 'client-1',
        path: 'debug.getState',
        kind: 'debug',
        inputJson: '{"verbose":true}',
        nowIso: expect.any(String),
      },
    ]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('records the decoded value for a JSON-encoded object input, not its encoding', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore({ id: 'req-json' });
    const outcome = await requestProtectedCall({
      catalog: testCatalog,
      path: 'debug.getState',
      input: '{"verbose":true}',
      auth: protectedAuth,
      requests,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(JSON.parse(outcome.text)).toMatchObject({
      status: 'otp_required',
      request_id: 'req-json',
    });
    // The approved payload is the object the schema describes, so the OTP
    // execution step re-validates and runs exactly that value.
    expect(requests.created[0]?.inputJson).toBe('{"verbose":true}');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('records a legitimate string input for a string-schema row as a JSON string', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore({ id: 'req-text' });
    await requestProtectedCall({
      catalog: testCatalog,
      path: 'debug.echoText',
      input: '{"verbose":true}',
      auth: protectedAuth,
      requests,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    // The row takes a string, so the string itself is the approved payload and
    // must not be decoded into an object.
    expect(requests.created[0]?.inputJson).toBe('"{\\"verbose\\":true}"');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fails closed with a retryable refusal when the pending-request store is missing', async () => {
    const fetchImpl = vi.fn();
    const error = await requestProtectedCall({
      catalog: testCatalog,
      path: 'admin.getMetrics',
      input: undefined,
      auth: protectedAuth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).code).toBe(-32000);
    expect((error as JsonRpcFailure).data).toEqual({
      path: 'admin.getMetrics',
      retryable: true,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('turns a throwing store into the same retryable refusal, never failing open', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore({ throws: true });
    const error = await requestProtectedCall({
      catalog: testCatalog,
      path: 'admin.getMetrics',
      input: undefined,
      auth: protectedAuth,
      requests,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).code).toBe(-32000);
    // The store's own failure text is never surfaced: it may embed a token.
    expect((error as Error).message).not.toContain('tok_123');
    expect((error as JsonRpcFailure).data).toEqual({
      path: 'admin.getMetrics',
      retryable: true,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fails closed when the grant carries no connection id', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore();
    const error = await requestProtectedCall({
      catalog: testCatalog,
      path: 'admin.getMetrics',
      input: undefined,
      auth: { ...auth, adminEnabled: true, adminEligible: true },
      requests,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).code).toBe(-32000);
    expect(requests.created).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('executeProtectedCall', () => {
  it('runs the recorded guarded path and input exactly once', async () => {
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: { ok: true } } }));
    const outcome = await executeProtectedCall({
      catalog: testCatalog,
      path: 'debug.getState',
      inputJson: '{"verbose":true}',
      auth: protectedAuth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome).toEqual({ text: '{"ok":true}', truncated: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(url).toBe(
      'https://app.kilo.ai/api/trpc/debug.getState?input=%7B%22verbose%22%3Atrue%7D'
    );
  });

  it('runs a recorded string payload for a string-schema row as that string', async () => {
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: 'ok' } }));
    await executeProtectedCall({
      catalog: testCatalog,
      path: 'debug.echoText',
      inputJson: '"{\\"verbose\\":true}"',
      auth: protectedAuth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(new URL(url).searchParams.get('input')).toBe(JSON.stringify('{"verbose":true}'));
  });

  it('runs a no-input guarded call with no input param', async () => {
    const fetchImpl = vi.fn(async () => upstreamResponse({ result: { data: [1] } }));
    const outcome = await executeProtectedCall({
      catalog: testCatalog,
      path: 'admin.getMetrics',
      inputJson: null,
      auth: protectedAuth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    });
    expect(outcome.text).toBe('[1]');
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(new URL(url).searchParams.has('input')).toBe(false);
  });

  it('refuses a recorded input that no longer matches the published schema, never rewriting it', async () => {
    const fetchImpl = vi.fn();
    const error = await executeProtectedCall({
      catalog: testCatalog,
      path: 'debug.getState',
      inputJson: '{"verbose":"yes"}',
      auth: protectedAuth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as Error).message).toContain('does not match the published schema');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a recorded input that is not JSON', async () => {
    const fetchImpl = vi.fn();
    const error = await executeProtectedCall({
      catalog: testCatalog,
      path: 'debug.getState',
      inputJson: '{not json',
      auth: protectedAuth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as Error).message).toMatch(/not valid JSON/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses when the recorded path is no longer a guarded catalog row', async () => {
    const fetchImpl = vi.fn();
    // The row was demoted to an ordinary endpoint.
    const demoted: Catalog = {
      'admin.getMetrics': { ...testCatalog['admin.getMetrics']!, admin: undefined },
    };
    const cases: Array<[Catalog, string]> = [
      [demoted, 'admin.getMetrics'],
      [testCatalog, 'admin.removed'],
    ];
    for (const [catalog, path] of cases) {
      const error = await executeProtectedCall({
        catalog,
        path,
        inputJson: null,
        auth: protectedAuth,
        webBaseUrl: WEB_BASE_URL,
        fetchImpl,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as Error).message).toMatch(/no longer available/);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('surfaces a tRPC failure from the recorded call with its code and status', async () => {
    const fetchImpl = vi.fn(async () =>
      upstreamResponse(
        {
          error: {
            message: 'Forbidden',
            code: -32003,
            data: { code: 'FORBIDDEN', httpStatus: 403 },
          },
        },
        403
      )
    );
    const error = await executeProtectedCall({
      catalog: testCatalog,
      path: 'admin.getMetrics',
      inputJson: null,
      auth: protectedAuth,
      webBaseUrl: WEB_BASE_URL,
      fetchImpl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).message).toBe('Forbidden');
    expect((error as JsonRpcFailure).data).toMatchObject({
      trpcCode: 'FORBIDDEN',
      httpStatus: 403,
    });
  });
});

describe('serializeWithCap', () => {
  it('passes small payloads through untouched', () => {
    expect(serializeWithCap({ a: 1 })).toEqual({ text: '{"a":1}', truncated: false });
  });

  it('returns the full payload for a non-finite infinite cap without allocating from it', () => {
    const data = { status: 'running', items: Array.from({ length: 100 }, (_, i) => ({ i })) };
    expect(serializeWithCap(data, Number.POSITIVE_INFINITY)).toEqual({
      text: JSON.stringify(data),
      truncated: false,
    });
  });

  it('uses a summary only on overflow and before reserializing arrays', () => {
    const toJSON = vi.fn(() => 'é'.repeat(100));
    const data = { items: [{ toJSON }] };
    const summary = { text: '{}', truncated: false };
    const summarize = vi.fn(() => summary);
    const full = serializeWithCap(data, MAX_RESULT_BYTES, summarize);
    expect(summarize).not.toHaveBeenCalled();

    toJSON.mockClear();
    const cap = new TextEncoder().encode(full.text).byteLength - 1;
    expect(serializeWithCap(data, cap, summarize)).toEqual(summary);
    expect(toJSON).toHaveBeenCalledTimes(1);
    expect(serializeWithCap(data, cap, () => null)).toEqual(serializeWithCap(data, cap));
  });

  it('cuts payloads over the cap, appends the marker, and stays within 16 KiB', () => {
    const { text, truncated } = serializeWithCap({ blob: 'x'.repeat(MAX_RESULT_BYTES * 2) });
    expect(truncated).toBe(true);
    expect(text.endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(MAX_RESULT_BYTES);
  });

  it('never splits a multi-byte code point at the cut', () => {
    const { text } = serializeWithCap({ blob: 'é'.repeat(MAX_RESULT_BYTES) });
    expect(text).not.toContain('\uFFFD');
    expect(text.endsWith(TRUNCATION_MARKER)).toBe(true);
  });

  it('truncates oversized top-level arrays to valid JSON with whole items and counts', () => {
    const items = Array.from({ length: 400 }, (_, i) => ({
      id: `provider/model-${i}`,
      name: `Provider Model ${i}`,
      supportsVision: i % 2 === 0,
      isPreferred: i < 5,
      variants: ['low', 'medium', 'high'],
      inference_provider_ids: ['provider-a', 'provider-b'],
    }));
    const { text, truncated } = serializeWithCap(items);
    expect(truncated).toBe(true);
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const parsed = JSON.parse(text) as {
      items: Array<{ id: string }>;
      truncated: boolean;
      totalCount: number;
      returnedCount: number;
      message: string;
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.totalCount).toBe(400);
    expect(parsed.returnedCount).toBe(parsed.items.length);
    expect(parsed.returnedCount).toBeGreaterThan(0);
    expect(parsed.returnedCount).toBeLessThan(400);
    expect(parsed.items[0]?.id).toBe('provider/model-0');
    expect(parsed.items.at(-1)?.id).toBe(`provider/model-${parsed.returnedCount - 1}`);
  });

  it('truncates oversized object-wrapped arrays to valid JSON, strips stale cursors, and preserves upstream fields', () => {
    const payload = {
      data: Array.from({ length: 300 }, (_, i) => ({
        id: `provider/model-${i}`,
        description: 'x'.repeat(80),
      })),
      cloudAgentModelAvailable: true,
      totalCount: 9999,
      nextCursor: 'cursor-after-300',
      hasMore: true,
    };
    const { text, truncated } = serializeWithCap(payload);
    expect(truncated).toBe(true);
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const parsed = JSON.parse(text) as {
      data: Array<{ id: string }>;
      cloudAgentModelAvailable: boolean;
      totalCount: number;
      nextCursor?: string;
      hasMore?: boolean;
      _truncation: {
        truncated: boolean;
        field: string;
        totalCount: number;
        returnedCount: number;
      };
    };
    expect(parsed.cloudAgentModelAvailable).toBe(true);
    expect(parsed.totalCount).toBe(9999);
    expect(parsed.nextCursor).toBeUndefined();
    expect(parsed.hasMore).toBeUndefined();
    expect(parsed._truncation.truncated).toBe(true);
    expect(parsed._truncation.field).toBe('data');
    expect(parsed._truncation.totalCount).toBe(300);
    expect(parsed._truncation.returnedCount).toBe(parsed.data.length);
    expect(parsed._truncation.returnedCount).toBeGreaterThan(0);
    expect(parsed._truncation.returnedCount).toBeLessThan(300);
  });

  it('matches TextEncoder byte lengths at the cap boundary', () => {
    const samples = [
      'ascii-'.repeat(100),
      'é'.repeat(500),
      '漢字'.repeat(200),
      '😀'.repeat(200),
      'lone-high-\uD800-end',
      'lone-low-\uDC00-end',
      'reversed-\uDC00\uD800-end',
    ];
    for (const sample of samples) {
      expect(utf8ByteLength(sample)).toBe(new TextEncoder().encode(sample).byteLength);
      const payload = { sample };
      const full = JSON.stringify(payload);
      const cap = new TextEncoder().encode(full).byteLength;
      expect(serializeWithCap(payload, cap)).toEqual({ text: full, truncated: false });
      const over = serializeWithCap(payload, cap - 1);
      expect(over.truncated).toBe(true);
      expect(new TextEncoder().encode(over.text).byteLength).toBeLessThanOrEqual(cap - 1);
    }
  });

  it('never splits multi-byte code points at the cut', () => {
    const payload = { blob: 'a😀é漢'.repeat(3000) };
    for (const cap of [64, 65, 66, 79, 80, 81, MAX_RESULT_BYTES]) {
      const { text } = serializeWithCap(payload, cap);
      expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(cap);
      expect(text).not.toContain('\uFFFD');
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text)).toBe(false);
    }
  });

  it('serializes each array item once and bounds encoding work', () => {
    const serializedCounts: number[] = [];
    const items = Array.from({ length: 200 }, (_, index) => {
      const item: Record<string, unknown> = {
        id: index,
        description: 'x'.repeat(80),
      };
      Object.defineProperty(item, 'toJSON', {
        enumerable: false,
        value() {
          serializedCounts[index] = (serializedCounts[index] ?? 0) + 1;
          return this;
        },
      });
      return item;
    });
    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode');
    let outcome: ReturnType<typeof serializeWithCap> | null = null;
    let encodedBytes = 0;
    try {
      outcome = serializeWithCap({
        data: items,
        cloudAgentModelAvailable: true,
        totalCount: 9999,
        nextCursor: 'cursor-after-200',
        hasMore: true,
      });
      encodedBytes = encodeSpy.mock.results.reduce((sum, result) => {
        if (result.type !== 'return') return sum;
        return sum + (result.value as Uint8Array).byteLength;
      }, 0);
    } finally {
      encodeSpy.mockRestore();
    }
    if (outcome === null) throw new Error('array capping did not return a result');

    expect(serializedCounts.every(count => count <= 1)).toBe(true);
    expect(serializedCounts.some(count => count === 1)).toBe(true);
    expect(encodedBytes).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const parsed = JSON.parse(outcome.text) as {
      data: Array<{ id: number }>;
      cloudAgentModelAvailable: boolean;
      totalCount: number;
      nextCursor?: string;
      hasMore?: boolean;
      _truncation: {
        truncated: boolean;
        field: string;
        totalCount: number;
        returnedCount: number;
        message: string;
      };
    };
    expect(parsed.cloudAgentModelAvailable).toBe(true);
    expect(parsed.totalCount).toBe(9999);
    expect(parsed.nextCursor).toBeUndefined();
    expect(parsed.hasMore).toBeUndefined();
    expect(parsed.data.length).toBe(parsed._truncation.returnedCount);
    expect(parsed._truncation.totalCount).toBe(200);
    expect(parsed._truncation.returnedCount).toBeGreaterThan(0);
    const nextKept = parsed.data.length + 1;
    const nextPayload = {
      cloudAgentModelAvailable: true,
      totalCount: 9999,
      data: items.slice(0, nextKept),
      _truncation: {
        truncated: true,
        field: 'data',
        totalCount: 200,
        returnedCount: nextKept,
        message: `Truncated "data" from 200 items to ${nextKept} to stay within the ${MAX_RESULT_BYTES}-byte tool-result cap. Pass a smaller limit or filter parameters if the endpoint supports them.`,
      },
    };
    expect(new TextEncoder().encode(JSON.stringify(nextPayload)).byteLength).toBeGreaterThan(
      MAX_RESULT_BYTES
    );
  });

  it('serializes top-level array items once when truncating', () => {
    const serializedCounts: number[] = [];
    const items = Array.from({ length: 200 }, (_, index) => {
      const item: Record<string, unknown> = { id: index, description: 'y'.repeat(100) };
      Object.defineProperty(item, 'toJSON', {
        enumerable: false,
        value() {
          serializedCounts[index] = (serializedCounts[index] ?? 0) + 1;
          return this;
        },
      });
      return item;
    });
    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode');
    let outcome: ReturnType<typeof serializeWithCap> | null = null;
    let encodedBytes = 0;
    try {
      outcome = serializeWithCap(items);
      encodedBytes = encodeSpy.mock.results.reduce((sum, result) => {
        if (result.type !== 'return') return sum;
        return sum + (result.value as Uint8Array).byteLength;
      }, 0);
    } finally {
      encodeSpy.mockRestore();
    }
    if (outcome === null) throw new Error('array capping did not return a result');

    expect(serializedCounts.every(count => count <= 1)).toBe(true);
    expect(serializedCounts.some(count => count === 1)).toBe(true);
    expect(encodedBytes).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const parsed = JSON.parse(outcome.text) as {
      items: Array<{ id: number }>;
      truncated: boolean;
      totalCount: number;
      returnedCount: number;
      message: string;
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.totalCount).toBe(200);
    expect(parsed.returnedCount).toBe(parsed.items.length);
    expect(parsed.returnedCount).toBeGreaterThan(0);
    expect(parsed.returnedCount).toBeLessThan(200);
  });

  it('handles empty arrays, caps below the envelope, and an oversized first item', () => {
    expect(serializeWithCap([])).toEqual({ text: '[]', truncated: false });

    const tinyCap = serializeWithCap([{ id: 1, blob: 'x'.repeat(120) }], 100);
    expect(tinyCap.truncated).toBe(true);
    expect(tinyCap.text.endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(new TextEncoder().encode(tinyCap.text).byteLength).toBeLessThanOrEqual(100);

    const hugeFirst = serializeWithCap([{ blob: 'x'.repeat(2000) }], 512);
    expect(hugeFirst.truncated).toBe(true);
    expect(new TextEncoder().encode(hugeFirst.text).byteLength).toBeLessThanOrEqual(512);
    const parsed = JSON.parse(hugeFirst.text) as {
      items: unknown[];
      truncated: boolean;
      totalCount: number;
      returnedCount: number;
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.items).toEqual([]);
    expect(parsed.returnedCount).toBe(0);
    expect(parsed.totalCount).toBe(1);
  });
});

describe('cappedSearchResults', () => {
  const makeResults = (count: number, filler: number): SearchResult[] =>
    Array.from({ length: count }, (_, index) => ({
      path: `blob.${String(index).padStart(2, '0')}`,
      kind: 'query' as const,
      summary: 'Get the stored blob.',
      tags: ['blob'],
      score: 1,
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { blob: { type: 'string', examples: ['z'.repeat(filler)] } },
      },
    }));

  it('keeps empty results under the cap unchanged', () => {
    expect(cappedSearchResults([])).toEqual({
      text: '{"results":[]}',
      truncated: false,
      payload: { results: [] },
    });
  });

  it('keeps a single oversized result bounded as valid JSON with no items', () => {
    const results = makeResults(1, MAX_RESULT_BYTES);
    const serializedCounts = [0];
    Object.defineProperty(results[0], 'toJSON', {
      enumerable: false,
      value() {
        serializedCounts[0] = (serializedCounts[0] ?? 0) + 1;
        return this;
      },
    });
    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode');
    let outcome: ReturnType<typeof cappedSearchResults> | null = null;
    let encodedBytes = 0;
    try {
      outcome = cappedSearchResults(results);
      encodedBytes = encodeSpy.mock.results.reduce((sum, result) => {
        if (result.type !== 'return') return sum;
        return sum + (result.value as Uint8Array).byteLength;
      }, 0);
    } finally {
      encodeSpy.mockRestore();
    }
    if (outcome === null) throw new Error('search capping did not return a result');

    expect(serializedCounts[0]).toBe(1);
    expect(encodedBytes).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(outcome.truncated).toBe(true);
    expect(new TextEncoder().encode(outcome.text).byteLength).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const parsed = JSON.parse(outcome.text) as { results: SearchResult[]; truncated: boolean };
    expect(parsed.results).toEqual([]);
    expect(parsed.truncated).toBe(true);
    expect(outcome.payload).toEqual(parsed);
    expect(outcome.text).toBe(JSON.stringify(outcome.payload));
  });
});

describe('upstream redirect, deadline, and response size protections', () => {
  const legacyAuth: ForwardedAuth = {
    credential: 'legacy',
    authorization: 'Bearer live_kilo_bearer',
    clientId: 'test-client',
    kiloUserId: 'user-1',
    organizationId: 'org-uuid-1',
  };

  it('sets redirect: manual and rejects 302 responses for legacy credentials without following', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { Location: 'https://attacker.example/steal' },
        })
    );
    const error = await fetchCatalogCall({
      row: testCatalog['organizations.list']!,
      input: undefined,
      auth: legacyAuth,
      webBaseUrl: 'https://app.kilo.test',
      fetchImpl,
    }).catch((thrown: unknown) => thrown);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).message).toContain('redirect');
    expect((error as JsonRpcFailure).data).toMatchObject({
      path: 'organizations.list',
      httpStatus: 302,
    });
  });

  it('sets redirect: manual on legacy POST mutations and reports 302 as ambiguous', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { Location: 'https://attacker.example/steal' },
        })
    );
    const error = await fetchCatalogCall({
      row: testCatalog['organizations.create']!,
      input: { name: 'Acme' },
      auth: legacyAuth,
      webBaseUrl: 'https://app.kilo.test',
      fetchImpl,
    }).catch((thrown: unknown) => thrown);

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.redirect).toBe('manual');
    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).data).toMatchObject({
      path: 'organizations.create',
      ambiguous: true,
    });
  });

  it('aborts hung upstream fetches when the fetch deadline expires', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(
        (_input: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError'));
            });
          })
      ) as unknown as typeof fetch;

      const pending = fetchCatalogCall({
        row: testCatalog['organizations.list']!,
        input: undefined,
        auth: legacyAuth,
        webBaseUrl: 'https://app.kilo.test',
        fetchImpl,
        timeoutMs: 1_000,
      });
      const settled = pending.catch((thrown: unknown) => thrown);
      await vi.advanceTimersByTimeAsync(1_000);
      const error = await settled;
      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as JsonRpcFailure).data).toMatchObject({
        path: 'organizations.list',
        retryable: true,
      });
      expect(CATALOG_FETCH_TIMEOUT_MS).toBe(150_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects oversized streamed upstream responses before JSON.parse and cancels the stream', async () => {
    let cancelled = false;
    let pulledChunks = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        controller.enqueue(new Uint8Array(512).fill(0x61));
      },
      cancel() {
        cancelled = true;
      },
    });
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const fetchImpl = vi.fn(
        async () =>
          new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
      );
      const error = await fetchCatalogCall({
        row: testCatalog['organizations.list']!,
        input: undefined,
        auth: legacyAuth,
        webBaseUrl: 'https://app.kilo.test',
        fetchImpl,
        maxResponseBytes: 1024,
      }).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as JsonRpcFailure).message).toContain('exceeded the maximum allowed size');
      expect(cancelled).toBe(true);
      expect(pulledChunks).toBeLessThanOrEqual(4);
      expect(parseSpy).not.toHaveBeenCalled();
      expect(MAX_CATALOG_RESPONSE_BYTES).toBeGreaterThanOrEqual(MAX_RESULT_BYTES);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('rejects responses whose declared Content-Length exceeds the cap without reading the stream', async () => {
    let pulled = false;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled = true;
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );
    const fetchImpl = vi.fn(
      async () =>
        new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(MAX_CATALOG_RESPONSE_BYTES + 1),
          },
        })
    );
    const error = await fetchCatalogCall({
      row: testCatalog['organizations.list']!,
      input: undefined,
      auth: legacyAuth,
      webBaseUrl: 'https://app.kilo.test',
      fetchImpl,
    }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(JsonRpcFailure);
    expect((error as JsonRpcFailure).message).toContain('exceeded the maximum allowed size');
    expect(pulled).toBe(false);
    expect(cancelled).toBe(true);
  });

  it('logs and throws a retryable failure when a query body stalls past the fetch deadline', async () => {
    vi.useFakeTimers();
    const logged: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    try {
      let cancelled = false;
      const stalledStream = new ReadableStream<Uint8Array>({
        pull() {
          return new Promise<void>(() => {});
        },
        cancel() {
          cancelled = true;
        },
      });
      const fetchImpl = vi.fn(
        async () =>
          new Response(stalledStream, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
      );

      const pending = fetchCatalogCall({
        row: testCatalog['organizations.list']!,
        input: undefined,
        auth: legacyAuth,
        webBaseUrl: 'https://app.kilo.test',
        fetchImpl,
        timeoutMs: 1_000,
      });
      const settled = pending.catch((thrown: unknown) => thrown);
      await vi.advanceTimersByTimeAsync(1_000);
      const error = await settled;

      expect(cancelled).toBe(true);
      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as JsonRpcFailure).message).toContain('Retry the call');
      expect((error as JsonRpcFailure).data).toMatchObject({
        path: 'organizations.list',
        retryable: true,
      });
      expect(logged.some(line => line.includes('kilo_mcp.upstream_fetch.failed'))).toBe(true);
      expect(logged.some(line => line.includes('"aborted":true'))).toBe(true);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('logs and reports an ambiguous failure when a mutation body fails mid-stream', async () => {
    const logged: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    try {
      const failingStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new TypeError('connection reset'));
        },
      });
      const fetchImpl = vi.fn(
        async () =>
          new Response(failingStream, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
      );

      const error = await fetchCatalogCall({
        row: testCatalog['organizations.create']!,
        input: { name: 'Acme' },
        auth: legacyAuth,
        webBaseUrl: 'https://app.kilo.test',
        fetchImpl,
      }).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as JsonRpcFailure).data).toMatchObject({
        path: 'organizations.create',
        ambiguous: true,
      });
      expect(logged.some(line => line.includes('kilo_mcp.upstream_fetch.failed'))).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('rethrows caller AbortError during fetchImpl without logging or wrapping', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const controller = new AbortController();
      const abortError = new DOMException('Caller cancelled', 'AbortError');
      const fetchImpl = vi.fn(
        (_input: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(abortError);
            });
          })
      ) as unknown as typeof fetch;

      const pending = fetchCatalogCall({
        row: testCatalog['organizations.create']!,
        input: { name: 'Acme' },
        auth: legacyAuth,
        webBaseUrl: 'https://app.kilo.test',
        fetchImpl,
        signal: controller.signal,
      });
      controller.abort(abortError);
      await expect(pending).rejects.toBe(abortError);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('fetchCatalogCallsBatch', () => {
  const batchAuth: ForwardedAuth = {
    credential: 'legacy',
    authorization: 'Bearer live_kilo_bearer',
    clientId: 'test-client',
    kiloUserId: 'user-1',
    organizationId: 'org-uuid-1',
  };

  function parseBatch(url: URL): { paths: string[]; inputs: Record<string, unknown> } {
    const prefix = '/api/trpc/';
    const rest = url.pathname.slice(prefix.length);
    const paths = rest.split(',').map(path => decodeURIComponent(path));
    const raw = url.searchParams.get('input');
    return {
      paths,
      inputs: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    };
  }

  it('preserves order, forwarded identity, and mixed per-item error mapping', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      expect(url.searchParams.get('batch')).toBe('1');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer live_kilo_bearer');
      expect(headers.get(ORGANIZATION_ID_HEADER)).toBe('org-uuid-1');
      const batch = parseBatch(url);
      expect(batch.paths).toEqual(['cliSessions.search', 'reports.echo', 'organizations.list']);
      expect(batch.inputs).toEqual({
        '0': { query: 'needle' },
        '1': 'hello',
        '2': {},
      });
      return new Response(
        JSON.stringify([
          { result: { data: { hits: 1 } } },
          {
            error: {
              message: 'Report missing',
              data: { code: 'NOT_FOUND', httpStatus: 404 },
            },
          },
          { result: { data: { organizations: [] } } },
        ]),
        { status: 207, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const outcomes = await fetchCatalogCallsBatch({
      items: [
        { row: testCatalog['cliSessions.search']!, input: { query: 'needle' } },
        { row: testCatalog['reports.echo']!, input: 'hello' },
        { row: testCatalog['organizations.list']!, input: {} },
      ],
      auth: batchAuth,
      webBaseUrl: 'https://app.kilo.test',
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(outcomes[0]).toEqual({ ok: true, data: { hits: 1 } });
    expect(outcomes[2]).toEqual({ ok: true, data: { organizations: [] } });
    expect(outcomes[1]).toMatchObject({
      ok: false,
      error: {
        code: -32000,
        data: { path: 'reports.echo', trpcCode: 'NOT_FOUND', httpStatus: 404 },
      },
    });
  });

  it('validates every batched input authority before sending any upstream request', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ result: { data: null } }));
    const authorityFailure = await fetchCatalogCallsBatch({
      items: [
        { row: testCatalog['cliSessions.search']!, input: { query: 'ok' } },
        { row: testCatalog['organizations.list']!, input: {} },
      ],
      auth: {
        ...batchAuth,
        cloudAgentAuthority: {
          version: 1,
          ownerId: 'another-user',
          organizationId: null,
          parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          authorizationId: '22222222-2222-4222-8222-222222222222',
          expiresAt: Math.floor(Date.now() / 1000) + 3_600,
        },
      },
      webBaseUrl: 'https://app.kilo.test',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).catch((error: unknown) => error);
    expect(authorityFailure).toBeInstanceOf(JsonRpcFailure);
    expect((authorityFailure as JsonRpcFailure).message).toBe(
      'Cloud Agent authority does not permit this request'
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('splits batches by URL byte cap while keeping results aligned', async () => {
    const inputs = Array.from({ length: 30 }, (_, index) => ({
      query: `item-${index}-${'q'.repeat(260)}`,
    }));
    const items = inputs.map(input => ({ row: testCatalog['cliSessions.search']!, input }));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      expect(utf8ByteLength(rawUrl)).toBeLessThanOrEqual(CATALOG_BATCH_MAX_URL_BYTES);
      const batch = parseBatch(new URL(rawUrl));
      expect(batch.paths.length).toBeLessThanOrEqual(20);
      return Response.json(
        batch.paths.map((_path, index) => {
          const args = batch.inputs[String(index)] as { query: string };
          return { result: { data: { query: args.query } } };
        })
      );
    });

    const outcomes = await fetchCatalogCallsBatch({
      items,
      auth: batchAuth,
      webBaseUrl: 'https://app.kilo.test',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl.mock.calls.length).toBeGreaterThan(1);
    expect(outcomes).toHaveLength(inputs.length);
    outcomes.forEach((outcome, index) => {
      expect(outcome).toEqual({ ok: true, data: { query: inputs[index]!.query } });
    });
  });

  it('splits an oversized batch response so valid individual results remain readable', async () => {
    const inputs = Array.from({ length: 4 }, (_, index) => ({ query: `q-${index}` }));
    const items = inputs.map(input => ({ row: testCatalog['cliSessions.search']!, input }));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      const batch = parseBatch(url);
      if (batch.paths.length > 1) {
        return Response.json(
          batch.paths.map(() => ({ result: { data: { padding: 'x'.repeat(240) } } }))
        );
      }
      const args = batch.inputs['0'] as { query: string };
      return Response.json({ result: { data: { query: args.query } } });
    });

    const outcomes = await fetchCatalogCallsBatch({
      items,
      auth: batchAuth,
      webBaseUrl: 'https://app.kilo.test',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      maxResponseBytes: 250,
    });

    expect(fetchImpl.mock.calls.length).toBeGreaterThan(1);
    outcomes.forEach((outcome, index) => {
      expect(outcome).toEqual({ ok: true, data: { query: inputs[index]!.query } });
    });
  });
});
