import { describe, expect, it, vi } from 'vitest';
import { createMcpHandler } from './index';
import {
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  META_SERVER_INFO,
  MODERN_PROTOCOL_VERSION,
} from './protocol-2026';
import {
  OTP_INPUT_REQUEST_KEY,
  parseOtpInputResponse,
  supportsFormElicitation,
} from './elicitation';
import type { Catalog, ForwardedAuth, ProtectedRequestsApi } from './types';

const CATALOG: Catalog = {
  'admin.users.ban': {
    path: 'admin.users.ban',
    kind: 'mutation',
    summary: 'Ban a user account.',
    tags: ['admin'],
    searchBlob: 'admin users ban',
    inputSchema: {
      type: 'object',
      properties: { userId: { type: 'string' } },
      required: ['userId'],
      additionalProperties: false,
    },
    admin: true,
  },
};

const ADMIN_AUTH: ForwardedAuth = {
  authorization: 'Bearer tok',
  kiloUserId: 'u_admin',
  clientId: 'client_1',
  sessionId: 'sess_1',
  adminEnabled: true,
  adminEligible: true,
};

function stubProtectedStore(overrides: Partial<ProtectedRequestsApi> = {}): ProtectedRequestsApi {
  return {
    async createProtectedRequest() {
      return { id: 'req_elic_123', expiresAt: '2026-12-19T13:00:00.000Z' };
    },
    async peekProtectedRequest() {
      return { status: 'pending' };
    },
    async verifyOtpAndClaim(input) {
      if (input.code === '654321' && input.id === 'req_elic_123') {
        return {
          status: 'ok',
          path: 'admin.users.ban',
          inputJson: JSON.stringify({ userId: 'u_bad' }),
        };
      }
      return { status: 'bad_code', attemptsRemaining: 4 };
    },
    ...overrides,
  };
}

function modernCallProtectedRequest(
  extraParams: Record<string, unknown> = {},
  capabilities: Record<string, unknown> = { elicitation: { form: {} } }
) {
  return new Request('https://mcp.kiloapps.io/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'call_protected',
      'Mcp-Param-Path': 'admin.users.ban',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'call_protected',
        arguments: { path: 'admin.users.ban', input: { userId: 'u_bad' } },
        ...extraParams,
        _meta: {
          [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
          [META_CLIENT_INFO]: { name: 'test-client', version: '1.0.0' },
          [META_CLIENT_CAPABILITIES]: capabilities,
        },
      },
    }),
  });
}

describe('MRTR form-mode elicitation (SEP-2322 / SEP-1036)', () => {
  it('detects form-mode elicitation capability per spec (empty {} or { form: {} })', () => {
    expect(supportsFormElicitation({ elicitation: {} })).toBe(true);
    expect(supportsFormElicitation({ elicitation: { form: {} } })).toBe(true);
    expect(supportsFormElicitation({ elicitation: { form: {}, url: {} } })).toBe(true);
    expect(supportsFormElicitation({ elicitation: { url: {} } })).toBe(false);
    expect(supportsFormElicitation({})).toBe(false);
    expect(supportsFormElicitation(null)).toBe(false);
  });

  it('parses inputResponses.otp accept, decline, cancel, and invalid shapes', () => {
    expect(
      parseOtpInputResponse({ otp: { action: 'accept', content: { code: '123456' } } })
    ).toEqual({ kind: 'accept', code: '123456' });
    expect(parseOtpInputResponse({ otp: { action: 'decline' } })).toEqual({
      kind: 'cancelled',
      action: 'decline',
    });
    expect(parseOtpInputResponse({ otp: { action: 'cancel' } })).toEqual({
      kind: 'cancelled',
      action: 'cancel',
    });
    expect(parseOtpInputResponse({}).kind).toBe('invalid');
  });

  it('completes the full 2-round-trip MRTR loop: input_required -> retry with inputResponses -> executeProtectedCall -> complete', async () => {
    const createSpy = vi.fn(async () => ({
      id: 'req_elic_123',
      expiresAt: '2026-12-19T13:00:00.000Z',
    }));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/trpc/user.getMe')) {
        return new Response(JSON.stringify({ result: { data: { isAdmin: true } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/trpc/admin.users.ban')) {
        return new Response(
          JSON.stringify({ result: { data: { banned: true, userId: 'u_bad' } } }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      protectedRequests: stubProtectedStore({ createProtectedRequest: createSpy }),
      fetchImpl,
    });

    // Round 1: initial call_protected -> resultType: "input_required"
    const r1 = await handler(modernCallProtectedRequest(), ADMIN_AUTH);
    expect(r1.status).toBe(200);
    const body1 = (await r1.json()) as {
      result: {
        resultType: string;
        requestState: string;
        inputRequests: {
          [OTP_INPUT_REQUEST_KEY]: {
            method: string;
            params: {
              mode: string;
              requestedSchema: { properties: { code: { pattern: string } }; required: string[] };
            };
          };
        };
        _meta: { [META_SERVER_INFO]: { name: string } };
      };
    };
    expect(body1.result.resultType).toBe('input_required');
    expect(body1.result.requestState).toBe('req_elic_123');
    expect(body1.result._meta[META_SERVER_INFO].name).toBe('kilo-mcp');
    expect(body1.result.inputRequests[OTP_INPUT_REQUEST_KEY]).toMatchObject({
      method: 'elicitation/create',
      params: {
        mode: 'form',
        requestedSchema: {
          type: 'object',
          properties: { code: { type: 'string', pattern: '^[0-9]{6}$' } },
          required: ['code'],
        },
      },
    });
    expect(createSpy).toHaveBeenCalledTimes(1);

    // Round 2: client retries call_protected with requestState + inputResponses.otp
    const r2 = await handler(
      modernCallProtectedRequest({
        requestState: body1.result.requestState,
        inputResponses: {
          [OTP_INPUT_REQUEST_KEY]: { action: 'accept', content: { code: '654321' } },
        },
      }),
      ADMIN_AUTH
    );
    expect(r2.status).toBe(200);
    const body2 = (await r2.json()) as {
      result: { resultType: string; isError?: boolean; content: Array<{ text: string }> };
    };
    expect(body2.result.resultType).toBe('complete');
    expect(body2.result.isError).toBeUndefined();
    expect(JSON.parse(body2.result.content[0].text)).toEqual({ banned: true, userId: 'u_bad' });
    // Round 2 MUST NOT create a second pending request!
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it('stops cleanly on MRTR decline/cancel without creating a duplicate request or calling upstream', async () => {
    const createSpy = vi.fn(async () => ({
      id: 'req_elic_123',
      expiresAt: '2026-12-19T13:00:00.000Z',
    }));
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      protectedRequests: stubProtectedStore({ createProtectedRequest: createSpy }),
      fetchImpl,
    });

    const res = await handler(
      modernCallProtectedRequest({
        requestState: 'req_elic_123',
        inputResponses: {
          [OTP_INPUT_REQUEST_KEY]: { action: 'decline' },
        },
      }),
      ADMIN_AUTH
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { resultType: string; isError: boolean; content: Array<{ text: string }> };
    };
    expect(body.result.resultType).toBe('complete');
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain('cancelled');
    expect(createSpy).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns an isError tool result with remaining attempts when MRTR retry supplies a bad OTP code', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/trpc/user.getMe')) {
        return new Response(JSON.stringify({ result: { data: { isAdmin: true } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('unexpected upstream call', { status: 500 });
    }) as unknown as typeof fetch;

    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      protectedRequests: stubProtectedStore(),
      fetchImpl,
    });

    const res = await handler(
      modernCallProtectedRequest({
        requestState: 'req_elic_123',
        inputResponses: {
          [OTP_INPUT_REQUEST_KEY]: { action: 'accept', content: { code: '000000' } },
        },
      }),
      ADMIN_AUTH
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { resultType: string; isError: boolean; content: Array<{ text: string }> };
    };
    expect(body.result.resultType).toBe('complete');
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain('4 attempts remaining');
  });

  it('preserves otp_required resultType=complete on 2026-07-28 when client lacks form elicitation', async () => {
    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      protectedRequests: stubProtectedStore(),
    });
    const res = await handler(
      modernCallProtectedRequest({}, { elicitation: { url: {} } }),
      ADMIN_AUTH
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { resultType: string; content: Array<{ text: string }> };
    };
    expect(body.result.resultType).toBe('complete');
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({
      status: 'otp_required',
      request_id: 'req_elic_123',
    });
  });

  it('preserves legacy 2025-11-25 otp_required tool result unchanged', async () => {
    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      protectedRequests: stubProtectedStore(),
    });
    const res = await handler(
      new Request('https://mcp.kiloapps.io/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2025-11-25',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'call_protected',
            arguments: { path: 'admin.users.ban', input: { userId: 'u_bad' } },
            _meta: {
              [META_CLIENT_CAPABILITIES]: { elicitation: {} },
            },
          },
        }),
      }),
      ADMIN_AUTH
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({
      status: 'otp_required',
      request_id: 'req_elic_123',
    });
  });
});
