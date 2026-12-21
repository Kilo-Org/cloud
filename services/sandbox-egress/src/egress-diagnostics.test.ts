import { describe, expect, it } from 'vitest';
import type { AwsStackProxyEgressDiagnostics } from '@kilocode/worker-utils/aws-stack-proxy';
import { EgressTransportError } from './destination.js';
import {
  classifyDestination,
  createEgressDiagnostics,
  withDnsDiagnostics,
} from './egress-diagnostics.js';
import { createPublicResolver } from './resolver.js';

function collector(now: () => number = () => Date.UTC(2026, 0, 1, 0, 0, 0)) {
  const logs: string[] = [];
  const reports: AwsStackProxyEgressDiagnostics[] = [];
  const diagnostics = createEgressDiagnostics({
    workerHost: 'worker.example.com',
    intervalMs: 3_600_000,
    log: line => logs.push(line),
    onReport: report => reports.push(report),
    now,
  });
  return { diagnostics, logs, reports };
}

describe('egress diagnostics', () => {
  it('classifies destinations into bounded host families', () => {
    expect(classifyDestination('worker.example.com', 'worker.example.com')).toBe('kilo_worker');
    expect(classifyDestination('WORKER.EXAMPLE.COM.', 'worker.example.com')).toBe('kilo_worker');
    expect(classifyDestination('models.dev', 'worker.example.com')).toBe('models_dev');
    expect(classifyDestination('api.models.dev', 'worker.example.com')).toBe('models_dev');
    expect(classifyDestination('api.github.com', 'worker.example.com')).toBe('scm');
    expect(classifyDestination('example.com', 'worker.example.com')).toBe('other');
    expect(classifyDestination(undefined, 'worker.example.com')).toBe('unknown');
  });

  it('rate-limits first-failure logs and emits one aggregate record per interval', () => {
    const c = collector();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      c.diagnostics.record('listener_max_connections', undefined, 'https');
      c.diagnostics.record('listener_max_connections', undefined, 'http');
    }
    c.diagnostics.record('doh_resolution_failed', 'example.com', 'https');
    expect(c.logs).toHaveLength(3);
    expect(c.logs.map(line => JSON.parse(line))).toEqual([
      {
        event: 'aws_stack_proxy_egress_failure',
        reason: 'listener_max_connections',
        destinationBucket: 'unknown',
        protocol: 'https',
      },
      {
        event: 'aws_stack_proxy_egress_failure',
        reason: 'listener_max_connections',
        destinationBucket: 'unknown',
        protocol: 'http',
      },
      {
        event: 'aws_stack_proxy_egress_failure',
        reason: 'doh_resolution_failed',
        destinationBucket: 'other',
        protocol: 'https',
      },
    ]);
    expect(c.logs.join('\n')).not.toContain('example.com');

    expect(c.diagnostics.flush()).toEqual({
      intervalMs: 3_600_000,
      endedAt: '2026-01-01T00:00:00.000Z',
      counts: [
        {
          reason: 'doh_resolution_failed',
          destinationBucket: 'other',
          protocol: 'https',
          count: 1,
        },
        {
          reason: 'listener_max_connections',
          destinationBucket: 'unknown',
          protocol: 'http',
          count: 3,
        },
        {
          reason: 'listener_max_connections',
          destinationBucket: 'unknown',
          protocol: 'https',
          count: 3,
        },
      ],
    });
    expect(c.reports).toHaveLength(1);
    expect(c.logs).toHaveLength(4);
    expect(c.diagnostics.flush()).toBeUndefined();

    c.diagnostics.record('listener_max_connections', undefined, 'https');
    expect(c.logs).toHaveLength(5);
    c.diagnostics.close();
    expect(c.logs).toHaveLength(6);
  });

  it('stamps each flushed interval with its own end time', () => {
    let now = Date.UTC(2026, 0, 1, 0, 0, 0);
    const c = collector(() => now);
    c.diagnostics.record('listener_max_connections', undefined, 'https');
    expect(c.diagnostics.flush()?.endedAt).toBe('2026-01-01T00:00:00.000Z');
    now += 60_000;
    c.diagnostics.record('listener_max_connections', undefined, 'https');
    expect(c.diagnostics.flush()?.endedAt).toBe('2026-01-01T00:01:00.000Z');
    c.diagnostics.close();
  });

  it('records a DNS timeout and ignores policy denials or client aborts', async () => {
    const c = collector();
    const timeout = withDnsDiagnostics(
      async () => {
        throw new DOMException('timed out', 'TimeoutError');
      },
      c.diagnostics,
      'http'
    );
    await expect(timeout('example.com', new AbortController().signal)).rejects.toThrow();
    expect(c.diagnostics.flush()?.counts).toEqual([
      {
        reason: 'doh_resolution_failed',
        destinationBucket: 'other',
        protocol: 'http',
        count: 1,
      },
    ]);

    const aborted = new AbortController();
    aborted.abort();
    const aborting = withDnsDiagnostics(
      async () => {
        throw new DOMException('aborted', 'AbortError');
      },
      c.diagnostics,
      'https'
    );
    await expect(aborting('example.com', aborted.signal)).rejects.toThrow();
    const denied = withDnsDiagnostics(
      async () => {
        throw new EgressTransportError('destination_denied');
      },
      c.diagnostics,
      'https'
    );
    await expect(denied('example.com', new AbortController().signal)).rejects.toThrow();
    expect(c.diagnostics.flush()).toBeUndefined();
    c.diagnostics.close();
  });

  it('excludes client cancellation during the last resolver attempt', async () => {
    const c = collector();
    const controller = new AbortController();
    let attempts = 0;
    const resolve = createPublicResolver(async () => {
      attempts += 1;
      if (attempts === 1) return new Response(null, { status: 503 });
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });
    const observed = withDnsDiagnostics(resolve, c.diagnostics, 'https');
    await expect(observed('example.com', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(c.diagnostics.flush()).toBeUndefined();
    c.diagnostics.close();
  });

  it('counts a resolver deadline during the last attempt', async () => {
    const c = collector();
    const controller = new AbortController();
    const deadline = new DOMException('timed out', 'TimeoutError');
    const resolve = createPublicResolver(async () => {
      controller.abort(deadline);
      throw new DOMException('aborted', 'AbortError');
    });
    const observed = withDnsDiagnostics(resolve, c.diagnostics, 'https');
    await expect(observed('example.com', controller.signal)).rejects.toThrow();
    expect(c.diagnostics.flush()?.counts).toEqual([
      {
        reason: 'doh_resolution_failed',
        destinationBucket: 'other',
        protocol: 'https',
        count: 1,
      },
    ]);
    c.diagnostics.close();
  });
});
