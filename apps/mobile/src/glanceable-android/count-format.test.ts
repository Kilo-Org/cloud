// eslint-disable-next-line import/no-nodejs-modules -- vitest-only probe seam: the app's clock probe reaches the native module through Node's own `require`, so the test must write to that cache
import { createRequire } from 'node:module';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only probe seam: the cache entry's `path` field is the resolved module's own directory
import { dirname } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatGlanceableClock } from './count-format';

const settings = vi.hoisted(() => ({
  language: 'en-US',
  uses24hourClock: false as boolean | null,
}));
vi.mock('@/i18n', () => ({
  i18n: {
    get language() {
      return settings.language;
    },
  },
}));
vi.mock('@/lib/utils', () => ({
  parseTimestamp: (at: string) => new Date(at),
  relativeTime: () => '',
  timeAgo: () => '',
}));

const nodeRequire = createRequire(import.meta.url);
const deviceLocalizationPath = nodeRequire.resolve('expo-localization');

/** Where the next case starts the fake clock, always past the probe's last memo stamp. */
let deviceClock = new Date(2026, 9, 9, 12, 0).getTime();
let calendarCalls = 0;

/**
 * Answer the app's device clock probe with `settings.uses24hourClock`.
 *
 * The probe reaches the native module through Node's own `require`, so
 * `vi.mock('expo-localization')` cannot reach it. Installing an entry in the
 * same CommonJS cache the probe reads is the seam, matching
 * `stubDeviceCalendars` in `src/lib/format.test.ts`. Each case starts the fake
 * clock past the previous case's memo stamp while staying on 2026-10-09.
 */
function stubDeviceCalendars(): void {
  nodeRequire.cache[deviceLocalizationPath] = {
    children: [],
    exports: {
      getCalendars: () => {
        calendarCalls += 1;
        return [{ uses24hourClock: settings.uses24hourClock }];
      },
    },
    filename: deviceLocalizationPath,
    id: deviceLocalizationPath,
    isPreloading: false,
    loaded: true,
    parent: null,
    path: dirname(deviceLocalizationPath),
    paths: [],
    require: nodeRequire,
  } satisfies NodeJS.Module;
  deviceClock += 2000;
  vi.useFakeTimers({ now: deviceClock });
}

beforeEach(() => {
  settings.language = 'en-US';
  settings.uses24hourClock = false;
  calendarCalls = 0;
  stubDeviceCalendars();
});
afterEach(() => {
  vi.useRealTimers();
  // A fake in the CommonJS cache would answer another file in this worker.
  // oxlint-disable-next-line typescript-eslint/no-dynamic-delete -- the cache is keyed by the resolved module path, so the key is only known at run time
  delete nodeRequire.cache[deviceLocalizationPath];
});

describe('Home wake and checked clock formatting', () => {
  it('honors the device 24-hour setting even when the app language normally uses 12-hour time', () => {
    settings.uses24hourClock = true;
    expect(formatGlanceableClock(new Date(2026, 9, 9, 18, 30).toISOString())).toBe('18:30');
    expect(formatGlanceableClock(new Date(2026, 9, 9, 0, 30).toISOString())).toBe('00:30');
  });

  it('honors the device 12-hour setting even when the app language normally uses 24-hour time', () => {
    settings.language = 'de';
    expect(formatGlanceableClock(new Date(2026, 9, 9, 18, 30).toISOString())).toMatch(/6:30.*PM/u);
  });

  it('uses language defaults only when the native clock preference is unavailable', () => {
    settings.language = 'de';
    settings.uses24hourClock = null;
    expect(formatGlanceableClock(new Date(2026, 9, 9, 18, 30).toISOString())).toBe('18:30');
  });

  it('includes a local calendar day for non-today wakes and old checked timestamps', () => {
    settings.uses24hourClock = true;
    const tomorrow = new Date(2026, 9, 10, 18, 30);
    const yesterday = new Date(2026, 9, 8, 18, 30);
    expect(formatGlanceableClock(tomorrow.toISOString())).toBe(
      new Intl.DateTimeFormat('en-US', {
        dateStyle: 'short',
        timeStyle: 'short',
        hourCycle: 'h23',
      }).format(tomorrow)
    );
    expect(formatGlanceableClock(yesterday.toISOString())).toBe(
      new Intl.DateTimeFormat('en-US', {
        dateStyle: 'short',
        timeStyle: 'short',
        hourCycle: 'h23',
      }).format(yesterday)
    );
    expect(formatGlanceableClock(tomorrow.toISOString())).not.toBe('18:30');
  });

  it('reads changes to the device clock setting on the next headless redraw', () => {
    const at = new Date(2026, 9, 9, 18, 30).toISOString();
    expect(formatGlanceableClock(at)).toMatch(/6:30.*PM/u);
    settings.uses24hourClock = true;
    vi.advanceTimersByTime(1000);
    expect(formatGlanceableClock(at)).toBe('18:30');
  });

  it('probes the device clock at most once per interval across several formats', () => {
    const at = new Date(2026, 9, 9, 18, 30).toISOString();
    formatGlanceableClock(at);
    formatGlanceableClock(at);
    formatGlanceableClock(new Date(2026, 9, 10, 18, 30).toISOString());
    expect(calendarCalls).toBe(1);
    vi.advanceTimersByTime(1000);
    formatGlanceableClock(at);
    expect(calendarCalls).toBe(2);
  });
});
