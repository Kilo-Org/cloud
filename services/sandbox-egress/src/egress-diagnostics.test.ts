import { describe, expect, it } from 'vitest';
import {
  awsStackProxyMessageSchema,
  type AwsStackProxyEgressDiagnostics,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { EgressTransportError } from './destination.js';
import {
  EGRESS_CAPACITY_WARNING_INTERVALS,
  EGRESS_CAPACITY_WARNING_UTILIZATION,
  classifyDestination,
  createEgressDiagnostics,
  isEgressCapacityHigh,
  withDnsDiagnostics,
} from './egress-diagnostics.js';
import { createPublicResolver } from './resolver.js';
import { flushDiagnosticsOnAbort } from './stack-proxy.js';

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

  it('reports quiet listener capacity without failures and resets peaks between intervals', () => {
    const c = collector();
    c.diagnostics.registerListener('https', 4);
    c.diagnostics.registerListener('http', 2);
    expect(c.diagnostics.flush()).toEqual({
      intervalMs: 3_600_000,
      endedAt: '2026-01-01T00:00:00.000Z',
      counts: [],
      capacity: [
        {
          protocol: 'http',
          limit: 2,
          activeSockets: 0,
          peakSockets: 0,
          peakUtilization: 0,
          rejected: 0,
          sustainedHighUtilization: false,
        },
        {
          protocol: 'https',
          limit: 4,
          activeSockets: 0,
          peakSockets: 0,
          peakUtilization: 0,
          rejected: 0,
          sustainedHighUtilization: false,
        },
      ],
    });

    for (let index = 0; index < 3; index += 1) c.diagnostics.connectionOpened('https');
    c.diagnostics.connectionOpened('http');
    c.diagnostics.connectionOpened('http');
    c.diagnostics.record('listener_max_connections', undefined, 'https');
    const busy = c.diagnostics.flush();
    expect(busy?.counts).toEqual([
      {
        reason: 'listener_max_connections',
        destinationBucket: 'unknown',
        protocol: 'https',
        count: 1,
      },
    ]);
    expect(busy?.capacity).toEqual([
      {
        protocol: 'http',
        limit: 2,
        activeSockets: 2,
        peakSockets: 2,
        peakUtilization: 1,
        rejected: 0,
        sustainedHighUtilization: false,
      },
      {
        protocol: 'https',
        limit: 4,
        activeSockets: 3,
        peakSockets: 3,
        peakUtilization: 0.75,
        rejected: 1,
        sustainedHighUtilization: false,
      },
    ]);
    // The rejection is counted once in the existing reason and mirrored, not added again.
    expect(busy?.capacity?.[1].rejected).toBe(busy?.counts[0].count);

    c.diagnostics.connectionClosed('https');
    const draining = c.diagnostics.flush();
    expect(draining?.capacity?.[1]).toMatchObject({
      activeSockets: 2,
      peakSockets: 3,
      peakUtilization: 0.75,
      rejected: 0,
    });
    c.diagnostics.connectionClosed('https');
    c.diagnostics.connectionClosed('https');
    c.diagnostics.connectionClosed('http');
    c.diagnostics.connectionClosed('http');
    expect(c.diagnostics.flush()?.capacity?.[1]).toMatchObject({
      activeSockets: 0,
      peakSockets: 2,
      peakUtilization: 0.5,
    });
    const idle = c.diagnostics.flush();
    expect(idle?.counts).toEqual([]);
    expect(idle?.capacity?.[1]).toMatchObject({
      activeSockets: 0,
      peakSockets: 0,
      peakUtilization: 0,
      rejected: 0,
    });
    c.diagnostics.close();
  });

  it('warns for sustained high utilization and resets the streak below the threshold', () => {
    expect(EGRESS_CAPACITY_WARNING_UTILIZATION).toBe(0.8);
    expect(EGRESS_CAPACITY_WARNING_INTERVALS).toBe(2);
    expect(isEgressCapacityHigh(3, 5)).toBe(false);
    expect(isEgressCapacityHigh(4, 5)).toBe(true);
    expect(isEgressCapacityHigh(1, 0)).toBe(false);

    const high = collector();
    high.diagnostics.registerListener('https', 5);
    for (let index = 0; index < 4; index += 1) high.diagnostics.connectionOpened('https');
    const first = high.diagnostics.flush();
    expect(first?.capacity?.[0]).toMatchObject({
      peakSockets: 4,
      peakUtilization: 0.8,
      sustainedHighUtilization: false,
    });
    expect(high.logs).toEqual([]);
    const second = high.diagnostics.flush();
    expect(second?.capacity?.[0].sustainedHighUtilization).toBe(true);
    expect(high.logs.map(line => JSON.parse(line))).toEqual([
      {
        event: 'aws_stack_proxy_listener_capacity_warning',
        protocol: 'https',
        limit: 5,
        activeSockets: 4,
        peakSockets: 4,
        peakUtilization: 0.8,
        rejected: 0,
      },
    ]);
    high.diagnostics.close();

    const low = collector();
    low.diagnostics.registerListener('https', 5);
    for (let index = 0; index < 3; index += 1) low.diagnostics.connectionOpened('https');
    expect(low.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(false);
    expect(low.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(false);
    expect(low.logs).toEqual([]);
    low.diagnostics.close();
  });

  it('resets the sustained warning streak after an interval below the threshold', () => {
    const c = collector();
    c.diagnostics.registerListener('https', 5);
    for (let index = 0; index < 4; index += 1) c.diagnostics.connectionOpened('https');
    expect(c.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(false);
    expect(c.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(true);
    expect(
      c.logs
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(line => line.event === 'aws_stack_proxy_listener_capacity_warning')
    ).toHaveLength(1);
    for (let index = 0; index < 4; index += 1) c.diagnostics.connectionClosed('https');
    expect(c.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(true);
    expect(c.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(false);
    for (let index = 0; index < 4; index += 1) c.diagnostics.connectionOpened('https');
    expect(c.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(false);
    expect(c.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(true);
    c.diagnostics.close();
  });

  it('does not advance the sustained warning streak on a close flush', () => {
    const c = collector();
    c.diagnostics.registerListener('https', 5);
    for (let index = 0; index < 4; index += 1) c.diagnostics.connectionOpened('https');
    expect(c.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(false);
    c.diagnostics.close();
    expect(c.logs).toEqual([]);
  });

  it('resets the sustained warning streak on a below-threshold final flush', () => {
    const c = collector();
    c.diagnostics.registerListener('https', 5);
    for (let index = 0; index < 4; index += 1) c.diagnostics.connectionOpened('https');
    expect(c.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(false);
    expect(c.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(true);
    for (let index = 0; index < 4; index += 1) c.diagnostics.connectionClosed('https');
    expect(c.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(true);
    expect(c.diagnostics.flushFinal()?.capacity?.[0].sustainedHighUtilization).toBe(false);
    for (let index = 0; index < 4; index += 1) c.diagnostics.connectionOpened('https');
    expect(c.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(false);
    c.diagnostics.close();
  });

  it('ignores invalid listener limits and clamps peak utilization to the reported limit', () => {
    const c = collector();
    c.diagnostics.registerListener('https', 0);
    c.diagnostics.record('listener_max_connections', undefined, 'https');
    const countsOnly = c.diagnostics.flush();
    expect(countsOnly?.capacity).toBeUndefined();
    expect(countsOnly?.counts).toHaveLength(1);

    c.diagnostics.registerListener('http', 2);
    for (let index = 0; index < 4; index += 1) c.diagnostics.connectionOpened('http');
    c.diagnostics.registerListener('http', 1);
    const clamped = c.diagnostics.flush();
    expect(clamped?.capacity?.[0]).toMatchObject({
      limit: 1,
      activeSockets: 4,
      peakSockets: 4,
      peakUtilization: 1,
    });
    expect(
      awsStackProxyMessageSchema.safeParse({ type: 'egress_diagnostics', diagnostics: clamped })
        .success
    ).toBe(true);
    c.diagnostics.close();
  });

  it('keeps one final report across abort and close without advancing the warning streak', () => {
    const controller = new AbortController();
    const c = collector();
    c.diagnostics.registerListener('https', 5);
    for (let index = 0; index < 4; index += 1) c.diagnostics.connectionOpened('https');
    expect(c.diagnostics.flush()?.capacity?.[0].sustainedHighUtilization).toBe(false);
    flushDiagnosticsOnAbort(controller.signal, c.diagnostics);
    controller.abort();
    expect(c.reports).toHaveLength(2);
    expect(c.reports[1]?.capacity?.[0].sustainedHighUtilization).toBe(false);
    expect(c.logs).toEqual([]);
    c.diagnostics.close();
    expect(c.reports).toHaveLength(2);
  });

  it('caps saturated listener rejections in one valid report for HTTP and TLS', () => {
    const c = collector();
    c.diagnostics.registerListener('http', 3);
    c.diagnostics.registerListener('https', 3);
    for (let index = 0; index < 1_000_001; index += 1) {
      c.diagnostics.record('listener_max_connections', undefined, 'http');
      c.diagnostics.record('listener_max_connections', undefined, 'https');
    }
    c.diagnostics.record('tls_client_hello_timeout', undefined, 'https');
    const report = c.diagnostics.flush();
    expect(report?.counts).toEqual([
      {
        reason: 'listener_max_connections',
        destinationBucket: 'unknown',
        protocol: 'http',
        count: 1_000_000,
      },
      {
        reason: 'listener_max_connections',
        destinationBucket: 'unknown',
        protocol: 'https',
        count: 1_000_000,
      },
      {
        reason: 'tls_client_hello_timeout',
        destinationBucket: 'unknown',
        protocol: 'https',
        count: 1,
      },
    ]);
    expect(report?.capacity).toEqual([
      {
        protocol: 'http',
        limit: 3,
        activeSockets: 0,
        peakSockets: 0,
        peakUtilization: 0,
        rejected: 1_000_000,
        sustainedHighUtilization: false,
      },
      {
        protocol: 'https',
        limit: 3,
        activeSockets: 0,
        peakSockets: 0,
        peakUtilization: 0,
        rejected: 1_000_000,
        sustainedHighUtilization: false,
      },
    ]);
    expect(
      awsStackProxyMessageSchema.safeParse({ type: 'egress_diagnostics', diagnostics: report })
        .success
    ).toBe(true);
    c.diagnostics.close();
  });
});
