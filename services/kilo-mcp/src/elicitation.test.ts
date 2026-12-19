import { describe, expect, it } from 'vitest';
import { createMcpHandler } from './index';
import {
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
} from './protocol-2026';
import { supportsFormElicitation } from './elicitation';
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

function stubProtectedStore(): ProtectedRequestsApi {
  return {
    async createProtectedRequest() {
      return { id: 'req_elic_123', expiresAt: '2026-12-19T13:00:00.000Z' };
    },
    async peekProtectedRequest() {
      return { status: 'pending' };
    },
    async verifyOtpAndClaim() {
      return { status: 'not_pending' as const };
    },
  };
}

describe('MRTR form-mode elicitation (SEP-2585 / SEP-1036)', () => {
  it('detects form-mode elicitation capability per spec (empty {} or { form: {} })', () => {
    expect(supportsFormElicitation({ elicitation: {} })).toBe(true);
    expect(supportsFormElicitation({ elicitation: { form: {} } })).toBe(true);
    expect(supportsFormElicitation({ elicitation: { form: {}, url: {} } })).toBe(true);
    expect(supportsFormElicitation({ elicitation: { url: {} } })).toBe(false);
    expect(supportsFormElicitation({})).toBe(false);
    expect(supportsFormElicitation(null)).toBe(false);
  });

  it('returns 2026-07-28 MRTR resultType=needsInput with OTP form schema on call_protected when client supports form elicitation', async () => {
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
            _meta: {
              [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
              [META_CLIENT_INFO]: { name: 'test-client', version: '1.0.0' },
              [META_CLIENT_CAPABILITIES]: { elicitation: { form: {} } },
            },
          },
        }),
      }),
      ADMIN_AUTH
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: {
        resultType: string;
        requests: Array<{
          id: string;
          method: string;
          params: {
            mode: string;
            requestedSchema: { properties: { code: { pattern: string } }; required: string[] };
          };
        }>;
        continueWith: { tool: string; request_id: string; expires_at: string };
      };
    };
    expect(body.result.resultType).toBe('needsInput');
    expect(body.result.requests[0]).toMatchObject({
      id: 'req_elic_123',
      method: 'elicitation/create',
      params: {
        mode: 'form',
        requestedSchema: {
          type: 'object',
          properties: {
            code: { type: 'string', pattern: '^[0-9]{6}$' },
          },
          required: ['code'],
        },
      },
    });
    expect(body.result.continueWith).toEqual({
      tool: 'submit_otp',
      request_id: 'req_elic_123',
      expires_at: '2026-12-19T13:00:00.000Z',
    });
  });

  it('preserves otp_required resultType=complete on 2026-07-28 when client lacks form elicitation', async () => {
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
          'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'call_protected',
          'Mcp-Param-Path': 'admin.users.ban',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'call_protected',
            arguments: { path: 'admin.users.ban', input: { userId: 'u_bad' } },
            _meta: {
              [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
              [META_CLIENT_INFO]: { name: 'test-client', version: '1.0.0' },
              [META_CLIENT_CAPABILITIES]: { elicitation: { url: {} } },
            },
          },
        }),
      }),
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
