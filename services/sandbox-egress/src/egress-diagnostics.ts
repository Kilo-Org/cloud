import { STANDARD_SCM_HOSTS } from '@kilocode/worker-utils/scm-capability-contract';
import type {
  AwsStackProxyEgressCount,
  AwsStackProxyEgressDiagnostics,
  AwsStackProxyListenerCapacity,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { EgressTransportError } from './destination.js';
import { ControlPlaneUnavailable, EgressLeaseError } from './egress-lease.js';
import type { PublicResolver } from './https-transport.js';

const DEFAULT_INTERVAL_MS = 60_000;
const MAX_COUNT = 1_000_000;
/** A listener at or above this peak utilization is under high load. */
export const EGRESS_CAPACITY_WARNING_UTILIZATION = 0.8;
/** High utilization in this many consecutive intervals is sustained and raises a warning. */
export const EGRESS_CAPACITY_WARNING_INTERVALS = 2;

type Protocol = AwsStackProxyEgressCount['protocol'];
type ListenerState = { limit: number; active: number; peak: number };
const PROTOCOLS: readonly Protocol[] = ['http', 'https'];

/** Whether peak listener utilization reached the sustained-load warning threshold. */
export function isEgressCapacityHigh(peakSockets: number, limit: number): boolean {
  return limit > 0 && peakSockets / limit >= EGRESS_CAPACITY_WARNING_UTILIZATION;
}

/** A bounded destination host family. The record never carries the hostname itself. */
export function classifyDestination(
  hostname: string | undefined,
  workerHost: string
): AwsStackProxyEgressCount['destinationBucket'] {
  if (!hostname) return 'unknown';
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const kilo = workerHost.toLowerCase().replace(/\.$/, '');
  if (host === kilo) return 'kilo_worker';
  if (host === 'models.dev' || host.endsWith('.models.dev')) return 'models_dev';
  if (STANDARD_SCM_HOSTS.includes(host)) return 'scm';
  return 'other';
}

function isTimeoutReason(reason: unknown) {
  return reason instanceof Error && reason.name === 'TimeoutError';
}

function isCancelledSignal(signal: AbortSignal) {
  return signal.aborted && !isTimeoutReason(signal.reason);
}

function isDnsFailure(error: unknown, signal: AbortSignal): boolean {
  if (isCancelledSignal(signal)) return false;
  if (error instanceof EgressTransportError) return error.code === 'dns_unavailable';
  if (error instanceof Error && error.name === 'TimeoutError') return true;
  if (error instanceof Error && error.name === 'AbortError' && signal.aborted)
    return isTimeoutReason(signal.reason);
  return false;
}

/** Counts resolver failures once per connection admission with the listener's protocol. */
export function withDnsDiagnostics(
  resolve: PublicResolver,
  diagnostics: EgressDiagnostics,
  protocol: Protocol
): PublicResolver {
  return async (hostname, signal) => {
    try {
      return await resolve(hostname, signal);
    } catch (error) {
      recordDohFailure(error, signal, diagnostics, hostname, protocol);
      throw error;
    }
  };
}

export function recordDohFailure(
  error: unknown,
  signal: AbortSignal,
  diagnostics: EgressDiagnostics,
  hostname: string,
  protocol: Protocol
) {
  if (isDnsFailure(error, signal)) diagnostics.record('doh_resolution_failed', hostname, protocol);
}

/** Records a lease failure with its specific cause; client cancellations stay silent. */
export function recordLeaseFailure(
  error: unknown,
  signal: AbortSignal,
  diagnostics: EgressDiagnostics,
  hostname: string | undefined,
  protocol: Protocol
) {
  if (isCancelledSignal(signal)) return;
  if (error instanceof EgressLeaseError) diagnostics.record(error.reason, hostname, protocol);
  else if (error instanceof ControlPlaneUnavailable)
    diagnostics.record('grant_unavailable', hostname, protocol);
}

export function recordUpstreamConnectFailure(
  signal: AbortSignal,
  diagnostics: EgressDiagnostics,
  hostname: string,
  protocol: Protocol
) {
  if (isCancelledSignal(signal)) return;
  diagnostics.record('upstream_connect_or_tls_failed', hostname, protocol);
}

export function recordUpstreamFailure(
  error: unknown,
  signal: AbortSignal,
  diagnostics: EgressDiagnostics,
  hostname: string,
  protocol: Protocol
) {
  if (error instanceof EgressTransportError && error.code === 'connection_failed')
    recordUpstreamConnectFailure(signal, diagnostics, hostname, protocol);
}

export type EgressDiagnostics = {
  record(
    reason: AwsStackProxyEgressCount['reason'],
    hostname: string | undefined,
    protocol: Protocol
  ): void;
  /** Registers a listener's actual limit so its capacity is reported every interval. */
  registerListener(protocol: Protocol, limit: number): void;
  /** Counts an accepted listener socket for the current interval's capacity. */
  connectionOpened(protocol: Protocol): void;
  connectionClosed(protocol: Protocol): void;
  /** Emits the current interval once if it has counts or capacity; tests use this. */
  flush(): AwsStackProxyEgressDiagnostics | undefined;
  /** Emits the final interval without advancing the sustained warning streak; abort uses this. */
  flushFinal(): AwsStackProxyEgressDiagnostics | undefined;
  close(): void;
};

export const noopEgressDiagnostics: EgressDiagnostics = {
  record() {},
  registerListener() {},
  connectionOpened() {},
  connectionClosed() {},
  flush() {
    return undefined;
  },
  flushFinal() {
    return undefined;
  },
  close() {},
};

export function createEgressDiagnostics(input: {
  workerHost: string;
  intervalMs?: number;
  onReport?: (report: AwsStackProxyEgressDiagnostics) => void;
  log?: (line: string) => void;
  now?: () => number;
}): EgressDiagnostics {
  const intervalMs = input.intervalMs ?? DEFAULT_INTERVAL_MS;
  const now = input.now ?? Date.now;
  const log = input.log ?? ((line: string) => console.warn(line));
  const counts = new Map<string, AwsStackProxyEgressCount>();
  const listeners = new Map<Protocol, ListenerState>();
  const highStreak = new Map<Protocol, number>();
  const warned = new Set<string>();
  let closed = false;
  let finalFlushed = false;

  function flushInterval(advanceWarning: boolean) {
    const sortedCounts = [...counts.values()].sort((a, b) =>
      `${a.reason}:${a.destinationBucket}:${a.protocol}`.localeCompare(
        `${b.reason}:${b.destinationBucket}:${b.protocol}`
      )
    );
    counts.clear();
    const rejectedByProtocol = new Map<Protocol, number>();
    for (const count of sortedCounts) {
      if (count.reason !== 'listener_max_connections') continue;
      rejectedByProtocol.set(
        count.protocol,
        Math.min(MAX_COUNT, (rejectedByProtocol.get(count.protocol) ?? 0) + count.count)
      );
    }
    const capacity: AwsStackProxyListenerCapacity[] = [];
    for (const protocol of PROTOCOLS) {
      const state = listeners.get(protocol);
      if (!state) continue;
      const peakSockets = Math.max(state.peak, state.active);
      const high = isEgressCapacityHigh(peakSockets, state.limit);
      const previousStreak = highStreak.get(protocol) ?? 0;
      const streak = high ? previousStreak + (advanceWarning ? 1 : 0) : 0;
      if (advanceWarning || !high) highStreak.set(protocol, streak);
      capacity.push({
        protocol,
        limit: state.limit,
        activeSockets: state.active,
        peakSockets,
        peakUtilization: Math.min(1, peakSockets / state.limit),
        rejected: rejectedByProtocol.get(protocol) ?? 0,
        sustainedHighUtilization: streak >= EGRESS_CAPACITY_WARNING_INTERVALS,
      });
      state.peak = state.active;
    }
    if (sortedCounts.length === 0 && capacity.length === 0) return undefined;
    const report: AwsStackProxyEgressDiagnostics = {
      intervalMs,
      endedAt: new Date(now()).toISOString(),
      counts: sortedCounts,
      ...(capacity.length > 0 ? { capacity } : {}),
    };
    if (sortedCounts.length > 0)
      log(
        JSON.stringify({
          event: 'aws_stack_proxy_egress_failures',
          intervalMs,
          endedAt: report.endedAt,
          counts: sortedCounts,
        })
      );
    for (const entry of capacity) {
      if (!entry.sustainedHighUtilization) continue;
      log(
        JSON.stringify({
          event: 'aws_stack_proxy_listener_capacity_warning',
          protocol: entry.protocol,
          limit: entry.limit,
          activeSockets: entry.activeSockets,
          peakSockets: entry.peakSockets,
          peakUtilization: entry.peakUtilization,
          rejected: entry.rejected,
        })
      );
    }
    warned.clear();
    input.onReport?.(report);
    return report;
  }

  function flush() {
    if (closed) return undefined;
    return flushInterval(true);
  }

  function flushFinal() {
    if (closed || finalFlushed) return undefined;
    finalFlushed = true;
    return flushInterval(false);
  }

  const timer = setInterval(() => {
    if (closed) return;
    flushInterval(true);
  }, intervalMs);
  timer.unref?.();

  return {
    record(reason, hostname, protocol) {
      if (closed) return;
      const destinationBucket = classifyDestination(hostname, input.workerHost);
      const key = `${reason}:${destinationBucket}:${protocol}`;
      const existing = counts.get(key);
      if (existing) existing.count = Math.min(MAX_COUNT, existing.count + 1);
      else counts.set(key, { reason, destinationBucket, protocol, count: 1 });
      if (warned.has(key)) return;
      warned.add(key);
      log(
        JSON.stringify({
          event: 'aws_stack_proxy_egress_failure',
          reason,
          destinationBucket,
          protocol,
        })
      );
    },
    registerListener(protocol, limit) {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_COUNT) return;
      const existing = listeners.get(protocol);
      if (existing) existing.limit = limit;
      else listeners.set(protocol, { limit, active: 0, peak: 0 });
    },
    connectionOpened(protocol) {
      if (closed) return;
      const state = listeners.get(protocol);
      if (!state) return;
      state.active += 1;
      if (state.active > state.peak) state.peak = state.active;
    },
    connectionClosed(protocol) {
      if (closed) return;
      const state = listeners.get(protocol);
      if (!state || state.active <= 0) return;
      state.active -= 1;
    },
    flush,
    flushFinal,
    close() {
      if (closed) return;
      flushFinal();
      closed = true;
      clearInterval(timer);
    },
  };
}
