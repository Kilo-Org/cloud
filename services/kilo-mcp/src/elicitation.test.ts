import { describe, expect, it } from 'vitest';
import { createMcpHandler } from './index';
import {
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
} from './protocol-2026';
import { URL_ELICITATION_REQUIRED_ERROR_CODE, supportsUrlElicitation } from './elicitation';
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
};

const NON_ADMIN_AUTH: ForwardedAuth = {
  authorization: 'Bearer tok',
  kiloUserId: 'u_user',
  clientId: 'client_1',
  sessionId: 'sess_2',
  adminEnabled: false,
};

function stubProtectedStore(): ProtectedRequestsApi {
  return {
    async createProtectedRequest() {
      return { id: 'req_elic_123', expiresAt: '2026-12-19T13:00:00.000Z' };
    },
    async claimProtectedRequest() {
      return { ok: false, reason: 'not_found' };
    },
    async countRecentProtectedRequests() {
      return 0;
    },
    async recordOtpFailure() {
      return { locked: false, attemptsRemaining: 4 };
    },
  };
}

describe('URL-mode elicitation (SEP-1036) and MRTR needsInput (SEP-2585)', () => {
  it('detects elicitation.url capability strictly', () => {
    expect(supportsUrlElicitation({ elicitation: { url: {} } })).toBe(true);
    expect(supportsUrlElicitation({ elicitation: { form: {} } })).toBe(false);
    expect(supportsUrlElicitation({ elicitation: {} })).toBe(false);
    expect(supportsUrlElicitation({})).toBe(false);
    expect(supportsUrlElicitation(null)).toBe(false);
  });

  it('returns 2026-07-28 MRTR resultType=needsInput on call_protected when client supports elicitation.url', async () => {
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
              [META_CLIENT_CAPABILITIES]: { elicitation: { url: {} } },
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
        requests: Array<{ method: string; params: { mode: string; elicitationId: string; url: string } }>;
        continueWith: { tool: string; request_id: string; expires_at: string };
      };
    };
    expect(body.result.resultType).toBe('needsInput');
    expect(body.result.requests[0]).toMatchObject({
      method: 'elicitation/create',
      params: {
        mode: 'url',
        elicitationId: 'req_elic_123',
        url: 'https://app.kilo.ai/mcp/protected-requests/req_elic_123',
      },
    });
    expect(body.result.continueWith).toEqual({
      tool: 'submit_otp',
      request_id: 'req_elic_123',
      expires_at: '2026-12-19T13:00:00.000Z',
    });
  });

  it('returns SEP-1036 -32042 URLElicitationRequiredError on 2025-11-25 call_protected when elicitation.url is declared', async () => {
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
          id: 2,
          method: 'tools/call',
          params: {
            name: 'call_protected',
            arguments: { path: 'admin.users.ban', input: { userId: 'u_bad' } },
            _meta: {
              [META_CLIENT_CAPABILITIES]: { elicitation: { url: {} } },
            },
          },
        }),
      }),
      ADMIN_AUTH
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      error: { code: number; data: { elicitations: Array<{ mode: string; url: string; elicitationId: string }> } };
    };
    expect(body.error.code).toBe(URL_ELICITATION_REQUIRED_ERROR_CODE);
    expect(body.error.data.elicitations[0]).toMatchObject({
      mode: 'url',
      elicitationId: 'req_elic_123',
      url: 'https://app.kilo.ai/mcp/protected-requests/req_elic_123',
    });
  });

  it('returns -32042 pointing to MCP settings when a non-admin caller with elicitation.url invokes a guarded endpoint', async () => {
    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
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
            name: 'call',
            arguments: { path: 'admin.users.ban', input: { userId: 'u_bad' } },
            _meta: {
              [META_CLIENT_CAPABILITIES]: { elicitation: { url: {} } },
            },
          },
        }),
      }),
      NON_ADMIN_AUTH
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      error: { code: number; data: { elicitations: Array<{ mode: string; url: string }> } };
    };
    expect(body.error.code).toBe(URL_ELICITATION_REQUIRED_ERROR_CODE);
    expect(body.error.data.elicitations[0]).toMatchObject({
      mode: 'url',
      url: 'https://app.kilo.ai/settings/mcp',
    });
  });

  it('preserves otp_required tool result when client does not declare elicitation.url', async () => {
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
          id: 4,
          method: 'tools/call',
          params: {
            name: 'call_protected',
            arguments: { path: 'admin.users.ban', input: { userId: 'u_bad' } },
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
