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
  if (header === null) return defaultMs;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(capMs, seconds * 1000);
  const at = Date.parse(header);
  if (Number.isFinite(at)) {
    const wait = at - Date.now();
    if (wait > 0) return Math.min(capMs, wait);
  }
  return defaultMs;
}
