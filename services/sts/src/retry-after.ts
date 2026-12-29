import { RETRY_AFTER_CAP_MS } from './constants';

/**
 * Parses `Retry-After` (delta-seconds or HTTP-date) as ms, clamped to `capMs`; returns `defaultMs`
 * when the header is absent, invalid, or not in the future.
 */
export function parseRetryAfterMs(
  response: Response,
  options: { defaultMs?: number | null; capMs?: number } = {}
): number | null {
  const { defaultMs = null, capMs = RETRY_AFTER_CAP_MS } = options;
  const header = response.headers.get('retry-after');
  const seconds = header === null ? NaN : Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(capMs, seconds * 1000);
  const at = header === null ? NaN : Date.parse(header);
  if (Number.isFinite(at) && at > Date.now()) return Math.min(capMs, at - Date.now());
  return defaultMs;
}
