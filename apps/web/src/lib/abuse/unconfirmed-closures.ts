import type { UnconfirmedDeviceClosures } from '@/lib/auth/device-session-realtime';

export const UNCONFIRMED_CLOSURES_TITLE = 'Socket closures unconfirmed';

/**
 * Names each receiver that did not confirm every closure, counted in accounts,
 * for example `session-ingest (7), event-service (11)`. Returns null when every
 * receiver confirmed all closures, so callers can omit the warning.
 */
export function describeUnconfirmedClosures(totals: UnconfirmedDeviceClosures): string | null {
  const parts = Object.entries(totals)
    .filter(([, count]) => count > 0)
    .map(([receiver, count]) => `${receiver} (${count.toLocaleString()})`);
  return parts.length === 0 ? null : parts.join(', ');
}

/**
 * The warning text shared by surfaces that report one request. The count is
 * accounts: a receiver counts a blocked account once, however many sockets it
 * had. A timeout can also mean the receiver closed the sockets but did not
 * confirm it, so the warning never claims that every listed session is open.
 */
export function unconfirmedClosureWarning(totals: UnconfirmedDeviceClosures): string | null {
  const summary = describeUnconfirmedClosures(totals);
  if (summary === null) return null;
  return `Accounts with unconfirmed closures, by service: ${summary}. A timeout can also mean a service closed the sockets without confirming it, so some sessions may still be open.`;
}

/**
 * The manual backfill adds the totals of many runs in one page visit, and an
 * account can be blocked again after an unblock. The running total therefore
 * counts closure attempts, not distinct accounts.
 */
export function unconfirmedClosureAttemptsWarning(
  totals: UnconfirmedDeviceClosures
): string | null {
  const summary = describeUnconfirmedClosures(totals);
  if (summary === null) return null;
  return `Unconfirmed account closure attempts this page visit, by service: ${summary}. A timeout can also mean a service closed the sockets without confirming it, so some sessions may still be open.`;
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
