import type { UnconfirmedDeviceClosures } from '@/lib/auth/device-session-realtime';

/**
 * Names each receiver that did not confirm every socket close, for example
 * `session-ingest: 7, event-service: 11`. Returns null when every receiver
 * confirmed all closures, so callers can omit the warning.
 */
export function describeUnconfirmedClosures(totals: UnconfirmedDeviceClosures): string | null {
  const parts = Object.entries(totals)
    .filter(([, count]) => count > 0)
    .map(([receiver, count]) => `${receiver}: ${count.toLocaleString()}`);
  return parts.length === 0 ? null : parts.join(', ');
}

/** Adds the unconfirmed closures of one request to a running total per receiver. */
export function addUnconfirmedClosures(
  total: UnconfirmedDeviceClosures,
  batch: UnconfirmedDeviceClosures
): UnconfirmedDeviceClosures {
  return {
    'session-ingest': total['session-ingest'] + batch['session-ingest'],
    'event-service': total['event-service'] + batch['event-service'],
  };
}
