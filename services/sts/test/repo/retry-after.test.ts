import { afterEach, expect, it, vi } from 'vitest';
import { parseRetryAfterMs } from '../../src/retry-after';

afterEach(() => {
  vi.restoreAllMocks();
});

it('reads the clock once for an HTTP-date header', () => {
  const at = Date.parse('Wed, 23 Sep 2026 02:00:45 GMT');
  const now = vi
    .spyOn(Date, 'now')
    .mockReturnValueOnce(at - 1_000)
    .mockReturnValueOnce(at + 1_000);

  const response = new Response(null, {
    headers: { 'retry-after': 'Wed, 23 Sep 2026 02:00:45 GMT' },
  });

  expect(parseRetryAfterMs(response, { defaultMs: 5_000 })).toBe(1_000);
  expect(now).toHaveBeenCalledTimes(1);
});

it('returns the default without reading the clock when the header is absent', () => {
  const now = vi.spyOn(Date, 'now');

  expect(parseRetryAfterMs(new Response(), { defaultMs: 5_000 })).toBe(5_000);
  expect(now).not.toHaveBeenCalled();
});
