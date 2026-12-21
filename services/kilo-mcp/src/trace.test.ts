import { describe, expect, it, vi } from 'vitest';
import { createMcpHandler } from './index';
import { extractTraceContext, logTracedMcpOperation, traceHeaders } from './trace';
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
      tracestate: 'vendor=1',
      baggage: 'k=v',
    });
    // When traceparent comes from _meta, HTTP tracestate/baggage from another span must NOT be mixed in.
    expect(
      extractTraceContext({ _meta: { traceparent: validTraceparent, baggage: 'override=1' } }, req)
    ).toEqual({
      traceparent: validTraceparent,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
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

  it('logs OpenTelemetry MCP semantic convention fields without leaking secrets', () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      logTracedMcpOperation({
        trace: {
          traceparent: validTraceparent,
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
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
        'mcp.method.name': 'tools/list',
        'mcp.protocol.version': '2025-11-25',
        success: true,
      });
    } finally {
      spy.mockRestore();
    }
  });
});
