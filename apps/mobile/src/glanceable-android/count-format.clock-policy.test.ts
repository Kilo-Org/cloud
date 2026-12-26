import { beforeEach, describe, expect, it, vi } from 'vitest';

import { formatGlanceableClock } from './count-format';

/**
 * A device that pads a twelve-hour clock is what the shared policy handles, and
 * no Node ICU locale does it, so the formatter is the seam here: the fake
 * serves the parts a Gujarati device returns for a short date plus 2:40 AM.
 */
const state = vi.hoisted(() => ({
  language: 'gu',
  uses24hourClock: false as boolean | null,
  parts: [] as { type: string; value: string }[],
  options: [] as Intl.DateTimeFormatOptions[],
}));

vi.mock('@/i18n', () => ({
  i18n: {
    get language() {
      return state.language;
    },
  },
}));

vi.mock('@/lib/utils', () => ({
  parseTimestamp: (at: string) => new Date(at),
}));

vi.mock('@/lib/intl-cache', () => {
  const formatter = {
    format: () => state.parts.map(part => part.value).join(''),
    formatToParts: () => state.parts,
  };
  return {
    dateTimeFormat: (_locale: string | undefined, options: Intl.DateTimeFormatOptions) => {
      state.options.push(options);
      return formatter;
    },
    deviceDecimalSeparator: () => '.',
    deviceUses24hourClock: () => state.uses24hourClock,
    durationFormat: () => formatter,
    listFormat: () => formatter,
    numberFormat: () => ({ format: () => '0' }),
    segmenter: () => formatter,
  };
});

const at = new Date(2024, 1, 9, 2, 40).toISOString();

beforeEach(() => {
  state.language = 'gu';
  state.uses24hourClock = false;
  state.options.length = 0;
});

describe('glanceable clock policy', () => {
  it('drops only the padded hour on a twelve-hour date-and-time pattern', () => {
    state.parts = [
      { type: 'day', value: '02' },
      { type: 'literal', value: '/' },
      { type: 'month', value: '09' },
      { type: 'literal', value: ', ' },
      { type: 'hour', value: '02' },
      { type: 'literal', value: ':' },
      { type: 'minute', value: '40' },
      { type: 'literal', value: ' ' },
      { type: 'dayPeriod', value: 'AM' },
    ];

    expect(formatGlanceableClock(at)).toBe('02/09, 2:40 AM');
    expect(state.options).toEqual([{ dateStyle: 'short', timeStyle: 'short', hourCycle: 'h12' }]);
  });

  it('keeps the padded hour of a twenty-four-hour clock', () => {
    state.uses24hourClock = true;
    state.parts = [
      { type: 'day', value: '02' },
      { type: 'literal', value: '/' },
      { type: 'month', value: '09' },
      { type: 'literal', value: ', ' },
      { type: 'hour', value: '02' },
      { type: 'literal', value: ':' },
      { type: 'minute', value: '40' },
    ];

    expect(formatGlanceableClock(at)).toBe('02/09, 02:40');
    expect(state.options).toEqual([{ dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }]);
  });

  it('leaves the language clock in place when the device reports no setting', () => {
    state.uses24hourClock = null;
    state.parts = [
      { type: 'hour', value: '02' },
      { type: 'literal', value: ':' },
      { type: 'minute', value: '40' },
      { type: 'literal', value: ' ' },
      { type: 'dayPeriod', value: 'AM' },
    ];

    expect(formatGlanceableClock(at)).toBe('2:40 AM');
    expect(state.options).toEqual([{ dateStyle: 'short', timeStyle: 'short' }]);
  });
});
