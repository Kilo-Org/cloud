import { describe, expect, it, vi } from 'vitest';
import { createMcpHandler } from './index';
import {
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
} from './protocol-2026';
import {
  clientSupportsFormElicitation,
  hashCanonicalInput,
  OTP_ELICITATION_KEY,
  signOtpRequestState,
  verifyOtpRequestState,
} from './mrtr';
import type { Catalog, ForwardedAuth, ProtectedRequestsApi } from './types';

const CATALOG: Catalog = {
  'organizations.admin.getMetrics': {
    path: 'organizations.admin.getMetrics',
    kind: 'query',
    summary: 'Admin metrics query.',
    inputSchema: {
      type: 'object',
      properties: { orgId: { type: 'string' } },
      required: ['orgId'],
      additionalProperties: false,
    },
    tags: ['admin'],
    searchBlob: 'admin metrics',
    admin: true,
  },
};

const ADMIN_AUTH: ForwardedAuth = {
  authorization: 'Bearer secret-kilo-admin-token',
  kiloUserId: 'admin-user-1',
  clientId: 'client-1',
  sessionId: 'sess-admin-1',
  adminEnabled: true,
  adminEligible: true,
};

function modernCallProtected(
  params: Record<string, unknown>,
  clientCapabilities: Record<string, unknown> = { elicitation: { form: {} } },
  extraHeaders: Record<string, string> = {}
) {
  return new Request('https://mcp.kiloapps.io/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'call_protected',
      'Mcp-Param-Path': 'organizations.admin.getMetrics',
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'call_protected',
        arguments: {
          path: 'organizations.admin.getMetrics',
          input: { orgId: 'org-1' },
        },
        ...params,
        _meta: {
          [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
          [META_CLIENT_INFO]: { name: 'mrtr-client', version: '1.0.0' },
          [META_CLIENT_CAPABILITIES]: clientCapabilities,
        },
      },
    }),
  });
}

function makeFakeProtectedStore(): {
  store: ProtectedRequestsApi;
  created: Array<{ id: string; path: string; inputJson: string | null }>;
} {
  const created: Array<{ id: string; path: string; inputJson: string | null }> = [];
  let seq = 0;
  let attempts = 0;
  const used = new Set<string>();
  const cancelled = new Set<string>();
  const store: ProtectedRequestsApi = {
    async createProtectedRequest(req) {
      seq += 1;
      const id = `req_${seq}`;
      created.push({ id, path: req.path, inputJson: req.inputJson });
      return { id, expiresAt: new Date(Date.now() + 300_000).toISOString() };
    },
    async peekProtectedRequest(id, sessionId) {
      const row = created.find(c => c.id === id);
      if (!row || sessionId !== ADMIN_AUTH.sessionId || used.has(id) || cancelled.has(id)) {
        return { status: 'gone' };
      }
      return { status: 'pending' };
    },
    async cancelProtectedRequest(id, sessionId) {
      if (sessionId === ADMIN_AUTH.sessionId && !used.has(id)) {
        cancelled.add(id);
      }
    },
    async verifyOtpAndClaim(input) {
      const row = created.find(c => c.id === input.id);
      if (!row || used.has(input.id) || cancelled.has(input.id)) return { status: 'not_pending' };
      if (input.code !== '123456') {
        attempts += 1;
        return { status: 'bad_code', attemptsRemaining: Math.max(0, 3 - attempts) };
      }
      used.add(input.id);
      return { status: 'ok', path: row.path, inputJson: row.inputJson };
    },
  };
  return { store, created };
}

describe('SEP-2322 MRTR + Form Elicitation for OTP-protected calls', () => {
  it('detects form elicitation capability accurately (default {}, explicit form, excludes url-only)', () => {
    expect(clientSupportsFormElicitation(undefined)).toBe(false);
    expect(clientSupportsFormElicitation({})).toBe(false);
    expect(clientSupportsFormElicitation({ elicitation: {} })).toBe(true);
    expect(clientSupportsFormElicitation({ elicitation: { form: {} } })).toBe(true);
    expect(clientSupportsFormElicitation({ elicitation: { url: {} } })).toBe(false);
    expect(clientSupportsFormElicitation({ elicitation: { url: {}, form: {} } })).toBe(true);
  });

  it('signs and verifies HMAC requestState bound to principal, session, path, canonical input, and expiry', async () => {
    const inputHash = await hashCanonicalInput({ b: 2, a: 1 });
    const reorderedHash = await hashCanonicalInput({ a: 1, b: 2 });
    expect(inputHash).toBe(reorderedHash);

    const token = await signOtpRequestState(
      {
        v: 1,
        rid: 'req_1',
        uid: 'u1',
        sid: 's1',
        path: 'organizations.admin.getMetrics',
        inputHash,
        exp: Math.floor(Date.now() / 1000) + 60,
      },
      'secret-key'
    );

    const valid = await verifyOtpRequestState({
      token,
      secret: 'secret-key',
      expectedUid: 'u1',
      expectedSid: 's1',
      expectedPath: 'organizations.admin.getMetrics',
      expectedInputHash: inputHash,
    });
    expect(valid?.rid).toBe('req_1');

    // Tampered signature
    expect(
      await verifyOtpRequestState({
        token: `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`,
        secret: 'secret-key',
        expectedUid: 'u1',
        expectedSid: 's1',
        expectedPath: 'organizations.admin.getMetrics',
        expectedInputHash: inputHash,
      })
    ).toBeNull();

    // Wrong principal / wrong input / expired
    expect(
      await verifyOtpRequestState({
        token,
        secret: 'secret-key',
        expectedUid: 'u2',
        expectedSid: 's1',
        expectedPath: 'organizations.admin.getMetrics',
        expectedInputHash: inputHash,
      })
    ).toBeNull();
    expect(
      await verifyOtpRequestState({
        token,
        secret: 'secret-key',
        expectedUid: 'u1',
        expectedSid: 's1',
        expectedPath: 'organizations.admin.getMetrics',
        expectedInputHash: await hashCanonicalInput({ a: 999 }),
      })
    ).toBeNull();
    expect(
      await verifyOtpRequestState({
        token,
        secret: 'secret-key',
        expectedUid: 'u1',
        expectedSid: 's1',
        expectedPath: 'organizations.admin.getMetrics',
        expectedInputHash: inputHash,
        nowMs: Date.now() + 120_000,
      })
    ).toBeNull();
  });

  it('runs one-step MRTR OTP elicitation (Round 1 -> bad code re-elicit -> Round 2 accept -> execute)', async () => {
    const { store } = makeFakeProtectedStore();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/user.getMe') {
        return Response.json({ result: { data: { isAdmin: true } } });
      }
      if (url.pathname === '/api/trpc/organizations.admin.getMetrics') {
        return Response.json({ result: { data: { activeUsers: 42 } } });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      protectedRequests: store,
      fetchImpl,
    });

    // Round 1: returns InputRequiredResult with elicitation/create + signed requestState
    const round1 = await handler(modernCallProtected({}), ADMIN_AUTH);
    expect(round1.status).toBe(200);
    const body1 = (await round1.json()) as {
      result: {
        resultType: string;
        requestState: string;
        inputRequests: Record<string, { method: string; params: { mode: string } }>;
      };
    };
    expect(body1.result.resultType).toBe('input_required');
    expect(body1.result.inputRequests[OTP_ELICITATION_KEY]?.method).toBe('elicitation/create');
    expect(body1.result.inputRequests[OTP_ELICITATION_KEY]?.params.mode).toBe('form');
    const requestState = body1.result.requestState;
    expect(typeof requestState).toBe('string');

    // Round 2a: wrong OTP re-elicits cleanly instead of failing the flow
    const wrongOtp = await handler(
      modernCallProtected({
        requestState,
        inputResponses: {
          [OTP_ELICITATION_KEY]: { action: 'accept', content: { otp: '000000' } },
          extraIgnoredKey: { foo: 'bar' },
        },
      }),
      ADMIN_AUTH
    );
    const wrongBody = (await wrongOtp.json()) as {
      result: {
        resultType: string;
        inputRequests: Record<string, { params: { message: string } }>;
      };
    };
    expect(wrongBody.result.resultType).toBe('input_required');
    expect(wrongBody.result.inputRequests[OTP_ELICITATION_KEY]?.params.message).toContain(
      '2 attempts remaining'
    );

    // Round 2b: correct OTP executes the protected call and returns complete CallToolResult
    const round2 = await handler(
      modernCallProtected({
        requestState,
        inputResponses: {
          [OTP_ELICITATION_KEY]: { action: 'accept', content: { otp: '123456' } },
        },
      }),
      ADMIN_AUTH
    );
    const body2 = (await round2.json()) as {
      result: { resultType: string; content: Array<{ text: string }> };
    };
    expect(body2.result.resultType).toBe('complete');
    expect(JSON.parse(body2.result.content[0]?.text ?? '{}')).toEqual({ activeUsers: 42 });

    // Tampered requestState is rejected as a JSON-RPC protocol error
    const tampered = await handler(
      modernCallProtected({
        requestState: `${requestState}x`,
        inputResponses: {
          [OTP_ELICITATION_KEY]: { action: 'accept', content: { otp: '123456' } },
        },
      }),
      ADMIN_AUTH
    );
    const tamperedBody = (await tampered.json()) as { error?: { code: number } };
    expect(tamperedBody.error?.code).toBe(-32602);
  });

  it('rejects malformed Round 2 OTPs without consuming attempts and normalizes spaced codes', async () => {
    const { store } = makeFakeProtectedStore();
    const verifySpy = vi.spyOn(store, 'verifyOtpAndClaim');
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/user.getMe') {
        return Response.json({ result: { data: { isAdmin: true } } });
      }
      if (url.pathname === '/api/trpc/organizations.admin.getMetrics') {
        return Response.json({ result: { data: { activeUsers: 42 } } });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      protectedRequests: store,
      fetchImpl,
    });
    const round1 = (await (await handler(modernCallProtected({}), ADMIN_AUTH)).json()) as {
      result: { requestState: string };
    };

    for (const otp of ['1'.repeat(16), '12345', 'abcdef', '123 4 56']) {
      const retry = (await (
        await handler(
          modernCallProtected({
            requestState: round1.result.requestState,
            inputResponses: { [OTP_ELICITATION_KEY]: { action: 'accept', content: { otp } } },
          }),
          ADMIN_AUTH
        )
      ).json()) as {
        result: {
          resultType: string;
          inputRequests: Record<string, { params: { message: string } }>;
        };
      };
      expect(retry.result.resultType).toBe('input_required');
      expect(retry.result.inputRequests[OTP_ELICITATION_KEY]?.params.message).toContain(
        '6-digit authenticator code'
      );
    }
    expect(verifySpy).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();

    const accepted = (await (
      await handler(
        modernCallProtected({
          requestState: round1.result.requestState,
          inputResponses: {
            [OTP_ELICITATION_KEY]: { action: 'accept', content: { otp: '123 456' } },
          },
        }),
        ADMIN_AUTH
      )
    ).json()) as { result: { resultType: string; content: Array<{ text: string }> } };
    expect(accepted.result.resultType).toBe('complete');
    expect(JSON.parse(accepted.result.content[0]?.text ?? '{}')).toEqual({ activeUsers: 42 });
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(verifySpy).toHaveBeenCalledWith(expect.objectContaining({ code: '123456' }));
  });

  it('handles user decline/cancel cleanly and falls back to two-tool flow when client lacks form elicitation', async () => {
    const { store } = makeFakeProtectedStore();
    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      protectedRequests: store,
    });

    // Polymorphic call_protected must not advertise a fixed outputSchema that would break
    // MCP SDK clients when MRTR round 2 returns arbitrary upstream API payloads.
    const listRes = await handler(
      new Request('https://mcp.kiloapps.io/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
          'Mcp-Method': 'tools/list',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/list',
          params: {
            _meta: {
              [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
              [META_CLIENT_INFO]: { name: 'mrtr-client', version: '1.0.0' },
              [META_CLIENT_CAPABILITIES]: { elicitation: { form: {} } },
            },
          },
        }),
      }),
      ADMIN_AUTH
    );
    const listedTools = (
      (await listRes.json()) as {
        result: {
          tools: Array<{
            name: string;
            outputSchema?: unknown;
            inputSchema: { properties: Record<string, Record<string, unknown>> };
          }>;
        };
      }
    ).result.tools;
    expect(listedTools.find(t => t.name === 'call_protected')?.outputSchema).toBeUndefined();
    expect(
      listedTools.find(t => t.name === 'call_protected')?.inputSchema.properties['path']?.[
        'x-mcp-header'
      ]
    ).toBe('Path');

    // Non-elicitation client gets normal CallToolResult with structuredContent
    const fallbackRes = await handler(modernCallProtected({}, {}), ADMIN_AUTH);
    const fallbackBody = (await fallbackRes.json()) as {
      result: {
        resultType: string;
        structuredContent?: { status: string; request_id: string };
      };
    };
    expect(fallbackBody.result.resultType).toBe('complete');
    expect(fallbackBody.result.structuredContent?.status).toBe('otp_required');

    // Elicitation client declining cancels cleanly without executing
    const r1 = (await (await handler(modernCallProtected({}), ADMIN_AUTH)).json()) as {
      result: { requestState: string };
    };
    const declined = (await (
      await handler(
        modernCallProtected({
          requestState: r1.result.requestState,
          inputResponses: { [OTP_ELICITATION_KEY]: { action: 'decline' } },
        }),
        ADMIN_AUTH
      )
    ).json()) as {
      result: { resultType: string; isError?: boolean; content: Array<{ text: string }> };
    };
    expect(declined.result.resultType).toBe('complete');
    expect(declined.result.isError).toBe(true);
    expect(declined.result.content[0]?.text).toContain('cancelled');

    // Declined request is invalidated in the store and cannot be redeemed later with accept + OTP
    const replayAfterDecline = (await (
      await handler(
        modernCallProtected({
          requestState: r1.result.requestState,
          inputResponses: {
            [OTP_ELICITATION_KEY]: { action: 'accept', content: { otp: '123456' } },
          },
        }),
        ADMIN_AUTH
      )
    ).json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(replayAfterDecline.result.isError).toBe(true);
    expect(replayAfterDecline.result.content[0]?.text).toContain('no longer pending');
    expect(replayAfterDecline.result.content[0]?.text).not.toContain('incorrect codes');

    // Final wrong OTP (attemptsRemaining === 0) returns terminal error instead of doomed input_required
    const exhaustedStore: ProtectedRequestsApi = {
      ...store,
      async verifyOtpAndClaim() {
        return { status: 'bad_code', attemptsRemaining: 0 };
      },
    };
    const exhaustedHandler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      protectedRequests: exhaustedStore,
      fetchImpl: async () => Response.json({ result: { data: { isAdmin: true } } }),
    });
    const ex1 = (await (await exhaustedHandler(modernCallProtected({}), ADMIN_AUTH)).json()) as {
      result: { requestState: string };
    };
    const ex2 = (await (
      await exhaustedHandler(
        modernCallProtected({
          requestState: ex1.result.requestState,
          inputResponses: {
            [OTP_ELICITATION_KEY]: { action: 'accept', content: { otp: '000000' } },
          },
        }),
        ADMIN_AUTH
      )
    ).json()) as {
      result: { resultType: string; isError?: boolean; content: Array<{ text: string }> };
    };
    expect(ex2.result.resultType).toBe('complete');
    expect(ex2.result.isError).toBe(true);
    expect(ex2.result.content[0]?.text).toContain('cancelled after too many incorrect codes');
  });
});
