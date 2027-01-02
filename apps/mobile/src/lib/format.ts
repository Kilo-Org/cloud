/* eslint-disable max-lines -- the mobile formatters share their locale cache rules and clock-padding contract in one module */
import {
  dateTimeFormat,
  deviceDecimalSeparator,
  deviceUses24hourClock,
  durationFormat,
  listFormat,
  numberFormat,
  segmenter,
} from '@/lib/intl-cache';

/**
 * Mobile money/date formatters. Unlike the shared `formatDollars`/`formatCents`
 * helpers (which pin `en-US`), these take an explicit locale so the active
 * app language drives the output. FormatJS fills the constructors Hermes omits.
 *
 * Money has one shape in this app, whichever locale writes it: the symbol leads
 * the number with no gap, and the locale keeps its own digits, group and
 * decimal separators and minus glyph (`$1,234.50`, `$1.234,50` for pt-BR,
 * `-$1.70`). `formatPrefixedUsd` is the building block, and callers pin their
 * own fraction digits through it (`$49` for a tier price); `formatPrefixedMoney`
 * is the two-decimal shape a balance or a spend uses, so two screens never
 * disagree about where the symbol sits.
 */

/**
 * What an unmeasured count prints. A dash keeps a numeric slot's shape without
 * claiming a number the screen has not read, which a zero would.
 */
export const UNMEASURED_VALUE = '—';

/**
 * A USD amount with the symbol in front of the number whatever the locale's
 * money pattern says. A right-to-left language puts the currency behind the
 * amount behind a no-break space ("0.00 $"), which reads as a different figure
 * beside the "$0.00" the same screen paints elsewhere; here the digits and
 * their separators are the locale's, and the sign the locale writes leads the
 * symbol (`-$5.00`, or the locale's own minus glyph). `options` pins the
 * fraction digits the surface needs, from none (`$49`) up to four below half a
 * cent.
 *
 * The formatter overrides `style` and `signDisplay`. Only amounts that round
 * to a negative value display a sign.
 */
export function formatPrefixedUsd(
  amount: number,
  locale: string,
  options: Intl.NumberFormatOptions = {}
): string {
  return prefixMoney(amount, locale, { ...options, style: 'decimal', signDisplay: 'negative' });
}

/** The prefixed figure one formatter shape writes, its sign composed in front. */
function prefixMoney(amount: number, locale: string, options: Intl.NumberFormatOptions): string {
  const parts = numberFormat(locale, options).formatToParts(amount);
  let sign = '';
  let digits = '';
  for (const part of parts) {
    if (part.type === 'minusSign' || part.type === 'plusSign') {
      sign += part.value;
    } else {
      digits += part.value;
    }
  }
  return `${sign}$${digits}`;
}

/** The two-decimal shape for balances and credit entries. */
const MONEY_OPTIONS: Intl.NumberFormatOptions = {
  style: 'decimal',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  signDisplay: 'negative',
};
const LEDGER_MONEY_OPTIONS: Intl.NumberFormatOptions = {
  ...MONEY_OPTIONS,
  signDisplay: 'exceptZero',
};

/**
 * A balance or a spend in the shape a reader compares between screens: two
 * fraction digits, the symbol leading the number whatever the locale's money
 * pattern says. The locale formatter still writes the digits, their separators
 * and the minus glyph (`formatPrefixedUsd`), so one account never reads `$0,00`
 * on one screen and `0,00 $` on the next, and a whole amount keeps its cents
 * (`$7.00`) beside a fraction (`$7.25`).
 *
 * A display still pins the run's own direction: the symbol and a leading sign
 * are neutral characters, which a right-to-left paragraph may move behind the
 * number.
 */
export function formatPrefixedMoney(amount: number, locale: string): string {
  return prefixMoney(amount, locale, MONEY_OPTIONS);
}

/** Sign nonzero credit entries. The caller isolates the amount in RTL text. */
export function formatSignedPrefixedMoney(amount: number, locale: string): string {
  return prefixMoney(amount, locale, LEDGER_MONEY_OPTIONS).replaceAll(BIDI_MARK, '');
}

/** Amounts below this render as a zero currency value at four fraction digits (50 µ$). */
export const CURRENCY_ZERO_THRESHOLD = 50 / 1_000_000;

export function formatDate(
  date: Date,
  locale: string,
  options: Intl.DateTimeFormatOptions = {}
): string {
  if (!Number.isFinite(date.getTime())) {
    return '';
  }
  return dateTimeFormat(locale, options).format(date);
}

const CLOCK_TIME: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };

/** How long a locale's zero digit stays reusable for 12-hour padding. */
const ZERO_DIGIT_CACHE_TTL_MS = 5 * 60 * 1000;
/** Maximum cached locale zero digits before the oldest entry is evicted. */
const ZERO_DIGIT_CACHE_MAX_ENTRIES = 32;

type ZeroDigitEntry = Readonly<{ value: string; createdAt: number }>;

const zeroDigitCache = new Map<string, ZeroDigitEntry>();
let activeZeroDigitLocale: string | undefined = undefined;

/** The locale's own zero digit, read once per active locale and reused. */
function localeZeroDigit(locale: string): string {
  const now = Date.now();
  if (activeZeroDigitLocale !== locale) {
    zeroDigitCache.clear();
    activeZeroDigitLocale = locale;
  }
  const entry = zeroDigitCache.get(locale);
  if (
    entry !== undefined &&
    now >= entry.createdAt &&
    now - entry.createdAt < ZERO_DIGIT_CACHE_TTL_MS
  ) {
    return entry.value;
  }
  const value = numberFormat(locale, { useGrouping: false }).format(0);
  if (zeroDigitCache.has(locale)) {
    zeroDigitCache.delete(locale);
  } else if (zeroDigitCache.size >= ZERO_DIGIT_CACHE_MAX_ENTRIES) {
    const oldest = zeroDigitCache.keys().next().value;
    if (oldest !== undefined) {
      zeroDigitCache.delete(oldest);
    }
  }
  zeroDigitCache.set(locale, { value, createdAt: now });
  return value;
}

/**
 * Join parts as `formatter.format` prints them: runtimes that normalize the
 * narrow no-break space around a day period in `format` keep it in the parts.
 */
function joinClockParts(parts: Intl.DateTimeFormatPart[]): string {
  return parts
    .map(part => part.value)
    .join('')
    .replaceAll('\u202F', ' ');
}

/**
 * Format `date` with the device's 12/24-hour preference applied to `options`.
 *
 * The device setting wins over the language's own clock; a device that reports
 * no setting leaves the language default in place. Asking for a numeric hour is
 * not enough: a locale whose short time pattern carries a padded hour pads it to
 * two digits even then, so Gujarati reads `02:40 AM` beside the `11:40 AM` that
 * English and Arabic print. The padded hour loses its leading zero on a
 * twelve-hour clock; every other character keeps the locale's own text, order
 * and digits. A twenty-four-hour clock keeps the padded hour, which is its
 * uniform-width convention.
 *
 * `timeZone` names the zone to read the clock in, for a caller whose surface was
 * grouped in that zone and must agree with it. Omitted, the clock reads the
 * runtime's zone, which is right for a clock beside a device timestamp.
 */
export function formatDeviceClock(
  date: Date,
  locale: string,
  options: Intl.DateTimeFormatOptions
): string {
  if (!Number.isFinite(date.getTime())) {
    return '';
  }
  const uses24hourClock = deviceUses24hourClock();
  const clockOptions: Intl.DateTimeFormatOptions =
    uses24hourClock === null ? options : { ...options, hourCycle: uses24hourClock ? 'h23' : 'h12' };
  const formatter = dateTimeFormat(locale, clockOptions);
  const parts = formatter.formatToParts(date);
  let hourPart: Intl.DateTimeFormatPart | undefined = undefined;
  let hasDayPeriod = false;
  for (const part of parts) {
    if (part.type === 'hour') {
      hourPart = part;
    } else if (part.type === 'dayPeriod') {
      hasDayPeriod = true;
    }
  }
  if (!hasDayPeriod || hourPart === undefined) {
    return joinClockParts(parts);
  }
  const zero = localeZeroDigit(locale);
  if (hourPart.value.length !== zero.length + 1 || !hourPart.value.startsWith(zero)) {
    return joinClockParts(parts);
  }
  return parts
    .map(part => (part === hourPart ? part.value.slice(zero.length) : part.value))
    .join('');
}

/**
 * Time of day in `locale` (`"2:40 AM"`), for a clock beside another.
 *
 * See `formatDeviceClock` for the device clock preference, padding rule and
 * `timeZone` handling.
 */
export function formatClockTime(date: Date, locale: string, timeZone?: string): string {
  return formatDeviceClock(
    date,
    locale,
    timeZone === undefined ? CLOCK_TIME : { ...CLOCK_TIME, timeZone }
  );
}

export function formatCalendarDate(value: string, locale: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime())) {
    return '';
  }
  return dateTimeFormat(locale, { timeZone: 'UTC' }).format(date);
}

export function formatNumber(
  value: number,
  locale: string,
  options: Intl.NumberFormatOptions = {}
): string {
  return numberFormat(locale, options).format(value);
}

export function formatPercent(value: number, locale: string): string {
  return numberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(value / 100);
}

export function formatList(values: readonly string[], locale: string): string {
  return listFormat(locale, { style: 'long', type: 'conjunction' }).format(values);
}

export function formatDuration(seconds: number, locale: string): string {
  return durationFormat(locale, { style: 'short' }).format(durationFields(seconds));
}

/**
 * A duration that always names its value. `Intl.DurationFormat` omits every
 * zero field, so `formatDuration` writes an empty string for a zero duration and
 * a line that appends it ends in a bare separator. Asking the same formatter to
 * keep the seconds field writes the zero one — `0 sec`, `0 Sek.`, `٠ s` — in the
 * reader's own catalog, so a counter that starts at zero never has an empty slot.
 */
export function formatDurationIncludingZero(seconds: number, locale: string): string {
  const formatted = formatDuration(seconds, locale);
  if (formatted.length > 0) {
    return formatted;
  }
  return durationFormat(locale, { style: 'short', secondsDisplay: 'always' }).format(
    durationFields(seconds)
  );
}

/** The fields `DurationFormat` reads, split from a whole number of seconds. */
function durationFields(seconds: number) {
  const wholeSeconds = Math.max(0, Math.floor(seconds));
  return {
    hours: Math.floor(wholeSeconds / 3600),
    minutes: Math.floor((wholeSeconds % 3600) / 60),
    seconds: wholeSeconds % 60,
  };
}

/** The unit steps. The byte step is whole; every larger step shows two digits. */
const FILE_SIZE_UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'] as const;

export function formatFileSize(bytes: number, locale: string): string {
  let value = bytes;
  let unit = 0;
  let fractionDigits = 0;
  // The step is 1000 because these are the ECMA-402 decimal unit identifiers.
  // ECMA-402 sanctions no kibibyte, mebibyte or gibibyte identifier, so a 1024
  // step could not keep the locale's own unit word and placement.
  //
  // The step is taken from the value as it will be displayed at that step, so
  // "999,999" would print "1,000 kB" and instead takes the next unit's name: a
  // reader never sees a figure the unit cannot hold. The last step is the top
  // one, so a larger count keeps it.
  while (unit < FILE_SIZE_UNITS.length - 1) {
    if (Number(value.toFixed(fractionDigits)) < 1000) {
      break;
    }
    value /= 1000;
    unit += 1;
    fractionDigits = 2;
  }
  return formatNumber(value, locale, {
    style: 'unit',
    unit: FILE_SIZE_UNITS[unit] ?? 'terabyte',
    // CLDR has no plural for the abbreviated byte unit ("564 byte"), so a whole
    // byte count takes the long form: "1 byte", "564 bytes", "564 octets".
    unitDisplay: fractionDigits === 0 ? 'long' : 'short',
    maximumFractionDigits: fractionDigits,
  });
}

export function firstGrapheme(value: string, locale: string): string {
  return (
    segmenter(locale, { granularity: 'grapheme' }).segment(value)[Symbol.iterator]().next().value
      ?.segment ?? ''
  );
}

const ELLIPSIS = '…';

/**
 * `text` as a single line of at most `maxGraphemes` user-perceived characters:
 * whitespace runs (line breaks included) collapse to single spaces, the ends
 * are trimmed, and a line longer than the cap is cut short at the cap with a
 * trailing ellipsis. A line that fits keeps its characters: the ellipsis means
 * a cut happened, never that the cap was counted in a different unit.
 *
 * A string no longer than the cap in code units holds no more characters than
 * that, so the common short case never reaches the segmenter. A real cut must
 * not split a character the reader sees as one: counted in code units it could
 * end on half a surrogate pair, and counted in code points it would still split
 * a family emoji or a Devanagari syllable with its vowel sign. The segmenter is
 * iterated only as far as the cap, so a long text costs the cap rather than its
 * own length.
 */
export function boundedOneLineExcerpt(text: string, maxGraphemes: number, locale: string): string {
  const oneLine = text.replaceAll(/\s+/gu, ' ').trim();
  if (oneLine.length <= maxGraphemes) {
    return oneLine;
  }
  let cut = '';
  let seen = 0;
  for (const { segment } of segmenter(locale, { granularity: 'grapheme' }).segment(oneLine)) {
    if (seen === maxGraphemes) {
      return `${cut.trimEnd()}${ELLIPSIS}`;
    }
    if (seen < maxGraphemes - 1) {
      cut += segment;
    }
    seen += 1;
  }
  return oneLine;
}

/** Characters with no bearing on a number's value but present in locale output. */
const BIDI_MARK = /[\u061C\u200E\u200F]/g;
/** The space characters a locale or a keyboard may use for a space-sized group separator. */
const SPACE_VARIANTS = /[ \u00A0\u202F]/gu;
/** Characters a locale's separator could contain that mean something in a RegExp body. */
const REGEXP_SPECIAL_CHARACTERS = /[.*+?^${}()|[\]\\]/g;
const DECIMAL_DIGIT = /\p{Nd}/u;

/**
 * Fold every Unicode decimal digit to ASCII. A keypad's digits follow its own
 * script, not the active app language: an Arabic keyboard types `٢٥` while the
 * `ar` locale formats with Latin digits. Unicode encodes each decimal digit set
 * as ten consecutive code points in ascending order, but adjacent sets share no
 * separator (the mathematical alphabets form one 50-code-point run), so a
 * digit's value is its offset from the start of its run modulo ten.
 */
export function foldDecimalDigits(value: string): string {
  return value.replaceAll(/\p{Nd}/gu, digit => {
    const codePoint = digit.codePointAt(0) ?? 0;
    let start = codePoint;
    while (DECIMAL_DIGIT.test(String.fromCodePoint(start - 1))) {
      start -= 1;
    }
    return String((codePoint - start) % 10);
  });
}

/** The separators and group sizes one locale's number formatter writes. */
type NumberFields = Readonly<{
  /** The group character, or `null` when the reading refuses grouping. */
  group: string | null;
  decimal: string;
  minus: string;
  firstSize: number;
  lastSize: number;
}>;

/** A locale's fields with the shape `readNumberText` tests input against. */
type NumberGrammar = NumberFields & Readonly<{ shape: RegExp }>;

/**
 * One grammar per locale. `Intl.NumberFormat` output is deterministic per
 * locale and options, so a process-lifetime cache reads the same grammar every
 * call would rebuild.
 */
const numberGrammars = new Map<string, NumberGrammar>();

/** One device-decimal reading: the variant grammar and its compiled shape. */
type DeviceReading = Readonly<{ grammar: NumberGrammar; shape: RegExp }>;

/** One cached device-decimal reading per (locale, device separator) pair. */
const deviceReadings = new Map<string, DeviceReading>();

/** The integer part of a shape pattern: plain digits, or grouped positions. */
function integerPattern(grammar: NumberFields): string {
  if (grammar.group === null) {
    return String.raw`\d+`;
  }
  const groupChar = escapeForRegExp(grammar.group);
  return String.raw`(?:\d+|\d{1,${grammar.firstSize}}(?:${groupChar}\d{${grammar.firstSize}})*${groupChar}\d{${grammar.lastSize}})`;
}

/** The shape `readNumberText` tests input against, compiled from a grammar. */
function numberShape(grammar: NumberFields): RegExp {
  return new RegExp(
    `^[+-]?(?:${integerPattern(grammar)}(?:${escapeForRegExp(grammar.decimal)}\\d*)?|${escapeForRegExp(grammar.decimal)}\\d+)$`
  );
}

/** The grammar of the numbers `locale` writes, read once from its own formatter. */
function numberGrammar(locale: string): NumberGrammar {
  let grammar = numberGrammars.get(locale);
  if (grammar === undefined) {
    const format = numberFormat(locale, { useGrouping: true });
    const parts = format.formatToParts(-12_345.6);
    const part = (type: Intl.NumberFormatPartTypes, fallback: string) =>
      parts.find(item => item.type === type)?.value.replaceAll(BIDI_MARK, '') ?? fallback;
    // The integer group sizes this locale writes: `[3]` for most, `[3, 2]` for
    // the Indian numbering system (hi, bn, gu, …), read from the formatter so
    // the grammar follows the same data that writes the numbers.
    const groupSizes = format
      .formatToParts(1_234_567_890)
      .filter(item => item.type === 'integer')
      .map(item => item.value.replaceAll(BIDI_MARK, '').length);
    const lastSize = groupSizes.at(-1) ?? 1;
    const fields: NumberFields = {
      group: part('group', ','),
      decimal: part('decimal', '.'),
      minus: part('minusSign', '-'),
      firstSize: groupSizes.at(-2) ?? lastSize,
      lastSize,
    };
    grammar = { ...fields, shape: numberShape(fields) };
    numberGrammars.set(locale, grammar);
  }
  return grammar;
}

/**
 * The device-decimal reading of `locale`'s grammar, built once per
 * (locale, device separator) pair. The variant grammar is cached with its
 * shape, so neither is rebuilt for a call that repeats the same pair.
 */
function deviceReading(
  locale: string,
  deviceDecimal: string,
  grammar: NumberGrammar
): DeviceReading {
  const key = `${locale}\u0000${deviceDecimal}`;
  let reading = deviceReadings.get(key);
  if (reading === undefined) {
    const variant: NumberFields = {
      ...grammar,
      // One character cannot be both, so a device separator that is also the
      // language's group character leaves that reading with no grouping.
      group: grammar.group === deviceDecimal ? null : grammar.group,
      decimal: deviceDecimal,
    };
    const shape = numberShape(variant);
    reading = { grammar: { ...variant, shape }, shape };
    deviceReadings.set(key, reading);
  }
  return reading;
}

const escapeForRegExp = (value: string): string =>
  value.replaceAll(REGEXP_SPECIAL_CHARACTERS, String.raw`\$&`);

/**
 * The value `text` reads as under one grammar's compiled shape, or `null` when
 * its separators do not sit where that grammar writes them. The returned
 * literal is ASCII so callers can compare magnitudes.
 */
function readNumberText(text: string, grammar: NumberFields, shape: RegExp): string | null {
  if (!shape.test(text)) {
    return null;
  }
  const ungrouped = grammar.group === null ? text : text.split(grammar.group).join('');
  return ungrouped.split(grammar.decimal).join('.');
}

/**
 * A number typed in the active locale as a plain ASCII decimal literal, or
 * `null` when the input is not one. Callers that compare magnitudes use this
 * form: a literal too large for a JS number stays a digit string instead of
 * collapsing into the same `null` a non-number produces.
 *
 * The language's own separators, digit shapes and group sizes decide what a
 * valid input is: at most one decimal separator, group separators only in the
 * positions that language writes, and none inside the fraction. A value that
 * does not match returns null.
 *
 * Ungrouped integers of any length are accepted, and grouping is optional: a
 * typed `1.234` has valid group positions even where the formatter leaves
 * four-digit numbers ungrouped.
 *
 * `deviceDecimal` is the decimal separator of the device's own number keyboard,
 * which on both platforms follows the device locale rather than the app
 * language: a German app language on a English (US) device offers only `.`
 * on `decimal-pad`. That reading is accepted when the language grammar cannot
 * read the input, and refused when both readings fit and disagree — `1.234` is
 * a thousand in German and 1.234 from a dot keypad, so the field cannot tell
 * which one the person meant.
 */
export function normalizeLocalizedNumber(
  value: string,
  locale: string,
  deviceDecimal: string | null = deviceDecimalSeparator()
): string | null {
  const grammar = numberGrammar(locale);
  let text = foldDecimalDigits(value.trim().replaceAll(BIDI_MARK, ''));
  if (grammar.group !== null && /^[\s\u00A0\u202F]+$/u.test(grammar.group)) {
    text = text.replaceAll(SPACE_VARIANTS, grammar.group);
  }
  if (grammar.minus !== '-') {
    text = text.split(grammar.minus).join('-');
  }
  const languageReading = readNumberText(text, grammar, grammar.shape);
  let deviceValue: string | null = null;
  if (deviceDecimal !== null && deviceDecimal !== grammar.decimal) {
    const reading = deviceReading(locale, deviceDecimal, grammar);
    deviceValue = readNumberText(text, reading.grammar, reading.shape);
  }
  if (languageReading === null) {
    return deviceValue;
  }
  if (deviceValue === null || deviceValue === languageReading) {
    return languageReading;
  }
  return null;
}

/** The literal `normalizeLocalizedNumber` accepts, read as a finite number. */
export function parseLocalizedNumber(
  value: string,
  locale: string,
  deviceDecimal: string | null = deviceDecimalSeparator()
): number | null {
  const normalized = normalizeLocalizedNumber(value, locale, deviceDecimal);
  if (normalized === null) {
    return null;
  }
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}
