import { describe, expect, it } from 'vitest';
import {
  isFreshPasskeyAuth,
  isFreshPasskeyAuthTimeMs,
  UTS_PASSKEY_CLOCK_SKEW_SECONDS,
} from './staff';

describe('UTS passkey freshness', () => {
  const nowSeconds = 1_800_000_000;
  const maxAgeSeconds = 30 * 60;
  const nowMs = nowSeconds * 1_000;
  const maxAgeMs = maxAgeSeconds * 1_000;

  it('exposes the canonical 60 second clock-skew constant', () => {
    expect(UTS_PASSKEY_CLOCK_SKEW_SECONDS).toBe(60);
  });

  it('pins exact millisecond skew and max-age boundaries', () => {
    expect(isFreshPasskeyAuthTimeMs(nowMs + 60_000, maxAgeMs, nowMs)).toBe(true);
    expect(isFreshPasskeyAuthTimeMs(nowMs + 60_001, maxAgeMs, nowMs)).toBe(false);
    expect(isFreshPasskeyAuthTimeMs(nowMs - maxAgeMs, maxAgeMs, nowMs)).toBe(true);
    expect(isFreshPasskeyAuthTimeMs(nowMs - maxAgeMs - 1, maxAgeMs, nowMs)).toBe(false);
  });

  it('rejects non-finite timestamps', () => {
    expect(isFreshPasskeyAuthTimeMs(Number.NaN, maxAgeMs, nowMs)).toBe(false);
    expect(isFreshPasskeyAuthTimeMs(Number.POSITIVE_INFINITY, maxAgeMs, nowMs)).toBe(false);
    expect(isFreshPasskeyAuthTimeMs(nowMs, maxAgeMs, Number.NaN)).toBe(false);
  });

  it('keeps isFreshPasskeyAuth aligned with the shared predicate', () => {
    const amr = ['passkey'];
    expect(isFreshPasskeyAuth(amr, nowSeconds + 60, maxAgeSeconds, nowSeconds)).toBe(true);
    expect(isFreshPasskeyAuth(amr, nowSeconds + 61, maxAgeSeconds, nowSeconds)).toBe(false);
    expect(isFreshPasskeyAuth(amr, nowSeconds - maxAgeSeconds, maxAgeSeconds, nowSeconds)).toBe(
      true
    );
    expect(isFreshPasskeyAuth(amr, nowSeconds - maxAgeSeconds - 1, maxAgeSeconds, nowSeconds)).toBe(
      false
    );
    expect(isFreshPasskeyAuth(['pwd'], nowSeconds, maxAgeSeconds, nowSeconds)).toBe(false);
    expect(isFreshPasskeyAuth(undefined, nowSeconds, maxAgeSeconds, nowSeconds)).toBe(false);
    expect(isFreshPasskeyAuth(amr, undefined, maxAgeSeconds, nowSeconds)).toBe(false);
  });
});
