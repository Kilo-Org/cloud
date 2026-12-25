import { type shouldPolyfill as shouldPolyfillDurationFormat } from '@formatjs/intl-durationformat/should-polyfill.js';
import { type shouldPolyfill as shouldPolyfillListFormat } from '@formatjs/intl-listformat/should-polyfill.js';
import { type shouldPolyfill as shouldPolyfillLocale } from '@formatjs/intl-locale/should-polyfill.js';
import { type shouldPolyfill as shouldPolyfillNumberFormat } from '@formatjs/intl-numberformat/should-polyfill.js';
import { type shouldPolyfill as shouldPolyfillPluralRules } from '@formatjs/intl-pluralrules/should-polyfill.js';
import { type shouldPolyfill as shouldPolyfillRelativeTimeFormat } from '@formatjs/intl-relativetimeformat/should-polyfill.js';
import { type shouldPolyfill as shouldPolyfillSegmenter } from '@formatjs/intl-segmenter/should-polyfill.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  dateTimeFormat,
  deviceTimeZone,
  durationFormat,
  listFormat,
  numberFormat,
  prewarmIntl,
  relativeTimeFormat,
  segmenter,
} from './intl-cache';

const probeCounter = vi.hoisted(() => {
  const state = { count: 0 };
  return {
    state,
    wrap<Args extends unknown[], Result>(
      actual: (...args: Args) => Result
    ): (...args: Args) => Result {
      return (...args) => {
        state.count += 1;
        return actual(...args);
      };
    },
  };
});

vi.mock('@formatjs/intl-durationformat/should-polyfill.js', async importOriginal => {
  const actual = await importOriginal<{ shouldPolyfill: typeof shouldPolyfillDurationFormat }>();
  return { ...actual, shouldPolyfill: probeCounter.wrap(actual.shouldPolyfill) };
});
vi.mock('@formatjs/intl-listformat/should-polyfill.js', async importOriginal => {
  const actual = await importOriginal<{ shouldPolyfill: typeof shouldPolyfillListFormat }>();
  return { ...actual, shouldPolyfill: probeCounter.wrap(actual.shouldPolyfill) };
});
vi.mock('@formatjs/intl-locale/should-polyfill.js', async importOriginal => {
  const actual = await importOriginal<{ shouldPolyfill: typeof shouldPolyfillLocale }>();
  return { ...actual, shouldPolyfill: probeCounter.wrap(actual.shouldPolyfill) };
});
vi.mock('@formatjs/intl-numberformat/should-polyfill.js', async importOriginal => {
  const actual = await importOriginal<{ shouldPolyfill: typeof shouldPolyfillNumberFormat }>();
  return { ...actual, shouldPolyfill: probeCounter.wrap(actual.shouldPolyfill) };
});
vi.mock('@formatjs/intl-pluralrules/should-polyfill.js', async importOriginal => {
  const actual = await importOriginal<{ shouldPolyfill: typeof shouldPolyfillPluralRules }>();
  return { ...actual, shouldPolyfill: probeCounter.wrap(actual.shouldPolyfill) };
});
vi.mock('@formatjs/intl-relativetimeformat/should-polyfill.js', async importOriginal => {
  const actual = await importOriginal<{
    shouldPolyfill: typeof shouldPolyfillRelativeTimeFormat;
  }>();
  return { ...actual, shouldPolyfill: probeCounter.wrap(actual.shouldPolyfill) };
});
vi.mock('@formatjs/intl-segmenter/should-polyfill.js', async importOriginal => {
  const actual = await importOriginal<{ shouldPolyfill: typeof shouldPolyfillSegmenter }>();
  return { ...actual, shouldPolyfill: probeCounter.wrap(actual.shouldPolyfill) };
});

/** Stands in for a formatter Hermes does not provide. */
function failingFormat(): never {
  throw new Error('boom');
}

/**
 * Stub the device zone the way a device that moved reports it: the production
 * probe builds a fresh `Intl.DateTimeFormat` with no zone and reads the zone it
 * resolved, so the stub answers `getZone()` for every formatter that pins none.
 */
function stubDeviceZone(getZone: () => string): void {
  const realIntl = Intl;
  // `Intl`'s properties are not enumerable, so a copy loses the constructors
  // the polyfill path reads: inherit the whole object instead.
  const stub: typeof Intl = Object.create(realIntl);
  Object.defineProperty(stub, 'DateTimeFormat', {
    value: function DateTimeFormat(
      locales?: string | string[],
      options?: Intl.DateTimeFormatOptions
    ): Intl.DateTimeFormat {
      return new realIntl.DateTimeFormat(locales, {
        ...options,
        timeZone: options?.timeZone ?? getZone(),
      });
    },
  });
  vi.stubGlobal('Intl', stub);
}

describe('intl-cache', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns one formatter per locale and options pair', () => {
    const options = { style: 'currency', currency: 'USD' } as const;
    expect(numberFormat('de', options)).toBe(numberFormat('de', options));
    expect(numberFormat('de', options)).not.toBe(numberFormat('fr', options));
    expect(numberFormat('de', options)).not.toBe(
      numberFormat('de', { style: 'currency', currency: 'EUR' })
    );
  });

  it('caches date and relative-time formatters the same way', () => {
    expect(dateTimeFormat('ja', { dateStyle: 'medium' })).toBe(
      dateTimeFormat('ja', { dateStyle: 'medium' })
    );
    expect(relativeTimeFormat('pl', { numeric: 'auto' })).toBe(
      relativeTimeFormat('pl', { numeric: 'auto' })
    );
  });

  it('reports the stubbed device zone, and re-reads it only after the check interval', () => {
    let zone = 'UTC';
    stubDeviceZone(() => zone);
    // A spy on `Date.now` moves the one-second check interval. `vi.useFakeTimers()`
    // is not usable here: the fake clock builds its `Intl` mirror once and
    // reinstalls that same mirror on every later call, so this case would read a
    // mirror built elsewhere and the zone cases below would receive it.
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      // Past the interval, so the probe reads the zone the stub reports.
      now += 2000;
      expect(deviceTimeZone()).toBe('UTC');

      // The device moved, but inside the interval the cached answer stands.
      zone = 'Pacific/Auckland';
      now += 200;
      expect(deviceTimeZone()).toBe('UTC');

      // Past the interval, the probe reads the zone the device now reports.
      now += 1800;
      expect(deviceTimeZone()).toBe('Pacific/Auckland');
    } finally {
      clock.mockRestore();
    }
  });

  it('formats in the locale it was asked for', () => {
    expect(dateTimeFormat('en', { weekday: 'long' }).format(new Date('2026-08-24T12:00:00Z'))).toBe(
      'Monday'
    );
  });

  it('formats in the new device time zone after the zone moves', () => {
    const instant = new Date('2026-11-04T01:10:00.000Z');
    const options = { hour: 'numeric', minute: '2-digit' } as const;
    let zone = 'UTC';
    stubDeviceZone(() => zone);
    vi.useFakeTimers();
    try {
      // Enough time for the probe to re-check the zone earlier tests cached.
      vi.advanceTimersByTime(2000);
      const utcFormatter = dateTimeFormat('en', options);
      expect(utcFormatter.format(instant)).toBe('1:10 AM');

      // The device zone moved, and enough time passed for the cache to notice.
      zone = 'Pacific/Auckland';
      vi.advanceTimersByTime(2000);
      const movedFormatter = dateTimeFormat('en', options);
      expect(movedFormatter).not.toBe(utcFormatter);
      expect(movedFormatter.format(instant)).toBe('2:10 PM');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a formatter it rebuilt inside the check interval', () => {
    const options = { weekday: 'long' } as const;
    let zone = 'UTC';
    stubDeviceZone(() => zone);
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(2000);
      const first = dateTimeFormat('en', options);
      // The zone moved, but inside the check interval the probe does not look
      // again, so the cache keeps the formatter it already built.
      zone = 'Pacific/Auckland';
      vi.advanceTimersByTime(200);
      expect(dateTimeFormat('en', options)).toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it('polyfills the constructors that Hermes omits', () => {
    const nativeIntl = Intl;
    vi.stubGlobal('Intl', {
      Collator: nativeIntl.Collator,
      DateTimeFormat: nativeIntl.DateTimeFormat,
      getCanonicalLocales: nativeIntl.getCanonicalLocales,
      NumberFormat: nativeIntl.NumberFormat,
      PluralRules: nativeIntl.PluralRules,
    });

    // First, deliberately: a tag no `@formatjs` locale list carries — the
    // others are `zh-Hans`, `zh-Hant`, `ht` and `pt-BR`. `shouldPolyfill`
    // cannot match one by lookup, so it falls through to the CLDR best-fit
    // matcher, which constructs `Intl.Locale`. This is the call that used to
    // throw, before any other had installed that polyfill.
    expect(numberFormat('mi', {}).format(1234.5)).toMatch(/1/);
    expect(relativeTimeFormat('de', { numeric: 'auto' }).format(-5, 'minute')).toBe(
      'vor 5 Minuten'
    );
    expect(numberFormat('de', {}).format(1234.5)).toContain('1.234,5');
    expect(listFormat('de', { type: 'conjunction' }).format(['A', 'B'])).toBe('A und B');
    expect(durationFormat('en', { style: 'short' }).format({ hours: 1 })).toContain('1');
    expect([...segmenter('en', { granularity: 'grapheme' }).segment('👨‍👩‍👧‍👦X')]).toHaveLength(2);
    expect(Intl.Locale).toBeTypeOf('function');
  });

  it('skips polyfill probes on formatter cache hits', async () => {
    // A fresh module instance gives this case its own empty caches and
    // one-time polyfill flags, so earlier cases cannot hide a miss probe.
    vi.resetModules();
    const fresh = await import('./intl-cache');
    const cases: [string, () => unknown][] = [
      [
        'numberFormat',
        () => fresh.numberFormat('da', { style: 'percent', maximumFractionDigits: 1 }),
      ],
      ['relativeTimeFormat', () => fresh.relativeTimeFormat('fi', { numeric: 'always' })],
      ['listFormat', () => fresh.listFormat('nb', { type: 'unit', style: 'narrow' })],
      ['durationFormat', () => fresh.durationFormat('cs', { style: 'long' })],
      ['segmenter', () => fresh.segmenter('hu', { granularity: 'word' })],
    ];
    for (const [name, format] of cases) {
      const beforeMiss = probeCounter.state.count;
      const first = format();
      const afterMiss = probeCounter.state.count;
      expect(afterMiss, `${name} should probe on a cache miss`).toBeGreaterThan(beforeMiss);

      const second = format();
      expect(probeCounter.state.count, `${name} should not probe on a cache hit`).toBe(afterMiss);
      expect(second, `${name} should return the cached instance`).toBe(first);
    }
  });

  it('prewarms the duration formatter once and swallows its failure', () => {
    let durationFormatAttempts = 0;
    // Inherit `Intl` so every other formatter stays native, and define only the
    // one the prewarm reaches. It must be a function, not an arrow: the prewarm
    // constructs it, and an arrow has no construct trap to run.
    const stub: typeof Intl = Object.create(Intl);
    Object.defineProperty(stub, 'DurationFormat', {
      value: function DurationFormat(): never {
        durationFormatAttempts += 1;
        return failingFormat();
      },
    });
    vi.stubGlobal('Intl', stub);

    // A locale no other case warms, so the caches cannot hide the attempt.
    expect(() => {
      prewarmIntl('sv');
    }).not.toThrow();
    expect(durationFormatAttempts).toBe(1);
  });
});
