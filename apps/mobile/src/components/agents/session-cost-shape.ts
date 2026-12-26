import { CURRENCY_ZERO_THRESHOLD } from '@/lib/format';

/**
 * Which display band a session cost falls in. One classifier decides the omit
 * band and the half-cent boundary for both the visible formatter and the
 * screen-reader spoken formatter, so the two surfaces cannot drift apart.
 *
 * - `omit`: null, undefined, non-finite, non-positive, or below
 *   `CURRENCY_ZERO_THRESHOLD` (1..49 µ$), which would render `$0.0000`.
 * - `whole-cents`: at or above half a cent (`>= 0.005` USD / 5000 µ$), shown
 *   with two decimals visually and rounded to whole cents in speech.
 * - `fractional-cents`: in the band between the omit threshold and half a cent,
 *   shown with four decimals visually and fractional cents in speech.
 */
export type SessionCostShape =
  | { kind: 'omit' }
  | { kind: 'whole-cents'; usd: number; microdollars: number }
  | { kind: 'fractional-cents'; usd: number; microdollars: number };

export function classifySessionCostShape(
  microdollars: number | null | undefined
): SessionCostShape {
  if (microdollars == null || !Number.isFinite(microdollars) || microdollars <= 0) {
    return { kind: 'omit' };
  }
  const usd = microdollars / 1_000_000;
  if (usd < CURRENCY_ZERO_THRESHOLD) {
    return { kind: 'omit' };
  }
  return {
    kind: usd >= 0.005 ? 'whole-cents' : 'fractional-cents',
    usd,
    microdollars,
  };
}
