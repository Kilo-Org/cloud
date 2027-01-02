export function formatDate(_date: Date, _locale: string): string {
  return '';
}

export function formatClockTime(_date: Date, _locale: string): string {
  return '';
}

export function dateTimeFormat(_locale: string, _options: object): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en');
}

export function parseTimestamp(_value: string | null | undefined): Date {
  return new Date(0);
}

const t = '2026-01-01T00:00:00Z';
const v = '2026-01-01';

export const a = formatDate(parseTimestamp(t), 'en'); // reported
export const b = formatClockTime(parseTimestamp(t), 'en'); // reported
export const c = dateTimeFormat('en', {}).format(parseTimestamp(t)); // reported
export const d = dateTimeFormat('en', {}).formatToParts(parseTimestamp(t)); // reported
export const e = new Intl.DateTimeFormat('en').format(parseTimestamp(t)); // reported
export const f = new Intl.DateTimeFormat('en').formatToParts(parseTimestamp(t)); // reported

const formatter = dateTimeFormat('en', { timeStyle: 'short' });
export const g = formatter.format(parseTimestamp(t)); // reported

const parsed = parseTimestamp(t);
export const h = formatDate(parsed, 'en'); // reported

const literal = new Date('2026-01-01T00:00:00Z');
export const i = formatDate(literal, 'en'); // reported

const template = new Date(`${v}T00:00:00Z`);
export const j = formatDate(template, 'en'); // reported

const concatenated = new Date(v + 'T00:00:00Z');
export const k = formatClockTime(concatenated, 'en'); // reported

export const l = dateTimeFormat('en', {}).format(new Date(v)); // reported

export const wrongBranch = () => {
  const date = parseTimestamp(t);
  if (Number.isNaN(date.getTime())) {
    return formatDate(date, 'en'); // reported
  }
  return '';
};

export const earlyReturnWithoutCheck = () => {
  const date = parseTimestamp(t);
  if (Number.isFinite(date.getTime())) {
    return '';
  }
  return formatDate(date, 'en'); // reported
};

export const guardedElse = () => {
  const date = parseTimestamp(t);
  if (Number.isFinite(date.getTime())) {
    return '';
  } else {
    return formatDate(date, 'en'); // reported
  }
};
