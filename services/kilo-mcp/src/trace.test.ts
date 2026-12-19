import { describe, expect, it, vi } from 'vitest';
import { extractTraceContext, logTracedMcpOperation, traceHeaders } from './trace';

describe('SEP-414 W3C trace context extraction', () => {
  const validTraceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

  it('extracts valid W3C traceparent and optional tracestate from params._meta', () => {
    const trace = extractTraceContext({
      name: 'call',
      arguments: { path: 'organizations.list' },
      _meta: {
        traceparent: validTraceparent,
        tracestate: 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7',
      },
    });
    expect(trace).toEqual({
      traceparent: validTraceparent,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      tracestate: 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7',
    });
    expect(traceHeaders(trace)).toEqual({
      traceparent: validTraceparent,
      tracestate: 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7',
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
});
