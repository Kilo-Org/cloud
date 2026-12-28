import { describe, expect, it, vi } from 'vitest';
import { createMcpHandler } from './index';
import {
  createRootTraceContext,
  extractTraceContext,
  logTracedMcpOperation,
  traceHeaders,
} from './trace';
import type { ForwardedAuth } from './types';

describe('SEP-414 W3C trace context extraction', () => {
  const validTraceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const httpTraceparent = '00-11111111111111111111111111111111-2222222222222222-01';

  it('extracts valid W3C traceparent, optional tracestate, and baggage from params._meta', () => {
    const trace = extractTraceContext({
      name: 'call',
      arguments: { path: 'organizations.list' },
      _meta: {
        traceparent: validTraceparent,
        tracestate: 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7',
        baggage: 'tenant=acme,env=prod',
      },
    });
    expect(trace).toEqual({
      traceparent: validTraceparent,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: '01',
      tracestate: 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7',
      baggage: 'tenant=acme,env=prod',
    });
    expect(traceHeaders(trace)).toEqual({
      traceparent: validTraceparent,
      tracestate: 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7',
      baggage: 'tenant=acme,env=prod',
    });
  });

  it('falls back to HTTP traceparent/tracestate/baggage headers when _meta omits them and prefers _meta when both exist', () => {
    const req = new Request('https://mcp.kiloapps.io/mcp', {
      method: 'POST',
      headers: {
        traceparent: httpTraceparent,
        tracestate: 'vendor=1',
        baggage: 'k=v',
      },
    });
    expect(extractTraceContext({}, req)).toEqual({
      traceparent: httpTraceparent,
      traceId: '11111111111111111111111111111111',
      spanId: '2222222222222222',
      traceFlags: '01',
      tracestate: 'vendor=1',
      baggage: 'k=v',
    });
    // When traceparent comes from _meta, HTTP tracestate/baggage from another span must NOT be mixed in.
    expect(
      extractTraceContext({ _meta: { traceparent: validTraceparent, baggage: 'override=1' } }, req)
    ).toEqual({
      traceparent: validTraceparent,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: '01',
      baggage: 'override=1',
    });
  });

  it('drops malformed tracestate (CRLF or oversized) while preserving valid traceparent', () => {
    const trace = extractTraceContext({
      _meta: {
        traceparent: validTraceparent,
        tracestate: 'evil=1\r\nX-Injected: yes',
      },
    });
    expect(trace).toEqual({
      traceparent: validTraceparent,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: '01',
    });
    expect(traceHeaders(trace)).toEqual({ traceparent: validTraceparent });

    const badBaggage = extractTraceContext({
      _meta: { traceparent: validTraceparent, baggage: 'k=v\r\nEvil: 1' },
    });
    expect(badBaggage?.baggage).toBeUndefined();
  });

  it('rejects invalid traceparent values (version ff, all-zero ids, malformed)', () => {
    for (const bad of [
      'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
      'not-a-traceparent',
      '00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01',
      123,
    ]) {
      expect(extractTraceContext({ _meta: { traceparent: bad } })).toBeUndefined();
    }
    expect(extractTraceContext(undefined)).toBeUndefined();
    expect(traceHeaders(undefined)).toEqual({});
  });

  it('creates fresh W3C-valid root contexts without tracestate or baggage', () => {
    const first = createRootTraceContext();
    const second = createRootTraceContext();
    for (const trace of [first, second]) {
      expect(trace.traceparent).toBe(`00-${trace.traceId}-${trace.spanId}-01`);
      expect(trace.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(trace.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(trace.traceId).not.toBe('0'.repeat(32));
      expect(trace.spanId).not.toBe('0'.repeat(16));
      expect(trace.traceFlags).toBe('01');
      expect(trace.tracestate).toBeUndefined();
      expect(trace.baggage).toBeUndefined();
      expect(traceHeaders(trace)).toEqual({ traceparent: trace.traceparent });
    }
    expect(first.traceparent).not.toBe(second.traceparent);
    expect(first.traceId).not.toBe(second.traceId);
    expect(first.spanId).not.toBe(second.spanId);
  });

  it('logs OpenTelemetry MCP semantic convention fields without leaking secrets', () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      logTracedMcpOperation({
        trace: {
          traceparent: validTraceparent,
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
          spanId: '00f067aa0ba902b7',
        },
        method: 'tools/call',
        protocolVersion: '2025-11-25',
        toolName: 'search',
        success: true,
        durationMs: 12.345,
      });
      expect(spy).toHaveBeenCalledOnce();
      const parsed = JSON.parse(String(spy.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(parsed).toEqual({
        event: 'mcp.server.operation',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        traceFlags: '01',
        'mcp.method.name': 'tools/call',
        'mcp.protocol.version': '2025-11-25',
        'gen_ai.tool.name': 'search',
        success: true,
        durationMs: 12.35,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('emits bounded error.type on failure and omits it on success', () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const trace = {
        traceparent: validTraceparent,
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
      };
      logTracedMcpOperation({
        trace,
        method: 'tools/call',
        protocolVersion: '2025-11-25',
        toolName: 'search',
        success: true,
        durationMs: 1,
        errorType: 'invalid_params',
        errorCode: -32602,
      });
      logTracedMcpOperation({
        trace,
        method: 'tools/call',
        protocolVersion: '2025-11-25',
        toolName: 'search',
        success: false,
        durationMs: 1,
        errorType: 'invalid_params',
        errorCode: -32602,
      });
      logTracedMcpOperation({
        trace,
        method: 'tools/call',
        protocolVersion: '2025-11-25',
        toolName: 'search',
        success: false,
        durationMs: 1,
        errorType: 'CustomError',
        errorCode: -99999,
      });
      logTracedMcpOperation({
        trace,
        method: 'tools/call',
        protocolVersion: '2025-11-25',
        toolName: 'search',
        success: false,
        durationMs: 1,
        errorType: 'method_not_found',
        errorCode: -32601,
      });
      logTracedMcpOperation({
        trace,
        method: 'tools/call',
        protocolVersion: '2025-11-25',
        toolName: 'search',
        success: false,
        durationMs: 1,
      });

      const logs = spy.mock.calls.map(
        call => JSON.parse(String(call[0])) as Record<string, unknown>
      );
      expect(logs[0]?.['error.type']).toBeUndefined();
      expect(logs[0]?.['error.code']).toBeUndefined();
      expect(logs[1]?.['error.type']).toBe('invalid_params');
      expect(logs[1]?.['error.code']).toBe(-32602);
      expect(logs[2]?.['error.type']).toBe('unknown');
      expect(logs[2]?.['error.code']).toBeUndefined();
      expect(logs[3]?.['error.type']).toBe('method_not_found');
      expect(logs[3]?.['error.code']).toBe(-32601);
      expect(logs[4]?.['error.type']).toBe('unknown');
      expect(logs[4]?.['error.code']).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('emits error.type on traced tools/call and non-tool RPC failures', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const handler = createMcpHandler({ catalog: {}, webBaseUrl: 'https://app.kilo.ai' });
      const auth: ForwardedAuth = {
        authorization: 'Bearer tok',
        kiloUserId: 'u_1',
        clientId: 'c_1',
      };
      const toolRes = await handler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2025-11-25',
            traceparent: validTraceparent,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'call',
              arguments: {},
              _meta: { traceparent: validTraceparent },
            },
          }),
        }),
        auth
      );
      expect(toolRes.status).toBe(200);

      const methodRes = await handler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2025-11-25',
            traceparent: validTraceparent,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'nonexistent/method',
            params: {},
          }),
        }),
        auth
      );
      expect(methodRes.status).toBe(200);

      const logs = spy.mock.calls.map(
        call => JSON.parse(String(call[0])) as Record<string, unknown>
      );
      expect(logs).toHaveLength(2);
      expect(logs[0]).toMatchObject({
        event: 'mcp.server.operation',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        'mcp.method.name': 'tools/call',
        'gen_ai.tool.name': 'call',
        success: false,
        'error.type': 'invalid_params',
        'error.code': -32602,
      });
      expect(logs[1]).toMatchObject({
        event: 'mcp.server.operation',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        'mcp.method.name': 'unknown',
        success: false,
        'error.type': 'method_not_found',
        'error.code': -32601,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('logs exactly one bounded error code for schema-invalid tools/call and non-tool failures', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const handler = createMcpHandler({ catalog: {}, webBaseUrl: 'https://app.kilo.ai' });
      const auth: ForwardedAuth = {
        authorization: 'Bearer tok',
        kiloUserId: 'u_1',
        clientId: 'c_1',
      };
      const invalidToolRes = await handler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2025-11-25',
            traceparent: validTraceparent,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {},
          }),
        }),
        auth
      );
      expect(invalidToolRes.status).toBe(200);
      const invalidToolBody = (await invalidToolRes.json()) as {
        error?: { code?: number };
      };
      expect(invalidToolBody.error?.code).toBe(-32602);

      const invalidMethodRes = await handler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2025-11-25',
            traceparent: validTraceparent,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'initialize',
            params: { protocolVersion: 123 },
          }),
        }),
        auth
      );
      expect(invalidMethodRes.status).toBe(200);

      const logs = spy.mock.calls.map(
        call => JSON.parse(String(call[0])) as Record<string, unknown>
      );
      expect(logs).toHaveLength(2);
      expect(logs[0]).toMatchObject({
        event: 'mcp.server.operation',
        'mcp.method.name': 'tools/call',
        success: false,
        'error.type': 'invalid_params',
        'error.code': -32602,
      });
      expect(logs[0]?.['gen_ai.tool.name']).toBeUndefined();
      expect(logs[1]).toMatchObject({
        event: 'mcp.server.operation',
        'mcp.method.name': 'initialize',
        success: false,
        'error.type': 'invalid_params',
        'error.code': -32602,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('logs the validated parent-id as spanId without forwarding it as a header', () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const trace = extractTraceContext({ _meta: { traceparent: validTraceparent } });
      expect(trace?.spanId).toBe('00f067aa0ba902b7');
      expect(traceHeaders(trace)).toEqual({ traceparent: validTraceparent });

      logTracedMcpOperation({
        trace: trace!,
        method: 'tools/call',
        protocolVersion: '2025-11-25',
        toolName: 'search',
        success: false,
        durationMs: 2,
        errorType: 'invalid_params',
      });
      const parsed = JSON.parse(String(spy.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        event: 'mcp.server.operation',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        success: false,
        'error.type': 'invalid_params',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('preserves W3C trace flags from validated traceparents in structured logs without forwarding', () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const sampledParent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
      const unsampledParent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00';
      for (const traceparent of [sampledParent, unsampledParent]) {
        const trace = extractTraceContext({ _meta: { traceparent } });
        const expectedFlags = traceparent.slice(53, 55);
        expect(trace?.traceFlags).toBe(expectedFlags);
        expect(traceHeaders(trace)).toEqual({ traceparent });
        logTracedMcpOperation({
          trace: trace!,
          method: 'tools/call',
          protocolVersion: '2025-11-25',
          toolName: 'search',
          success: true,
          durationMs: 1,
        });
      }
      const logs = spy.mock.calls.map(
        call => JSON.parse(String(call[0])) as Record<string, unknown>
      );
      expect(logs).toHaveLength(2);
      expect(logs[0]?.traceFlags).toBe('01');
      expect(logs[1]?.traceFlags).toBe('00');
      expect(logs[0]?.spanId).toBe('00f067aa0ba902b7');
      expect(logs[1]?.spanId).toBe('00f067aa0ba902b7');
    } finally {
      spy.mockRestore();
    }
  });

  it('emits OTel structured logs on non-tools/call MCP methods traced via HTTP headers', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const handler = createMcpHandler({ catalog: {}, webBaseUrl: 'https://app.kilo.ai' });
      const auth: ForwardedAuth = {
        authorization: 'Bearer tok',
        kiloUserId: 'u_1',
        clientId: 'c_1',
      };
      const res = await handler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2025-11-25',
            traceparent: validTraceparent,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        }),
        auth
      );
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledOnce();
      const parsed = JSON.parse(String(spy.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        event: 'mcp.server.operation',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        'mcp.method.name': 'tools/list',
        'mcp.protocol.version': '2025-11-25',
        success: true,
      });
    } finally {
      spy.mockRestore();
    }
  });
});
