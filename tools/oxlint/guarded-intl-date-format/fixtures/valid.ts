export function formatDate(_date: Date, _locale: string, _options?: object): string {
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

const timestamp = '2026-01-01T00:00:00Z';
const epochMs = 1_750_000_000_000;
const value = '2026-01-01';

const parsed = parseTimestamp(timestamp);

export const finiteTernary = Number.isFinite(parsed.getTime()) ? formatDate(parsed, 'en') : '';

export const nanTernary = Number.isNaN(parsed.getTime()) ? '' : formatDate(parsed, 'en');

export const instanceGuardTernary =
  parsed instanceof Date && Number.isNaN(parsed.getTime()) ? '' : formatDate(parsed, 'en');

export const negatedTernary = !Number.isNaN(parsed.getTime()) ? formatClockTime(parsed, 'en') : '';

export const ifPositive = () => {
  if (!Number.isNaN(parsed.getTime())) {
    return formatDate(parsed, 'en');
  }
  return '';
};

export const ifFinite = () => {
  if (Number.isFinite(parsed.getTime())) {
    return formatDate(parsed, 'en');
  }
  return '';
};

export const ifElse = () => {
  if (Number.isNaN(parsed.getTime())) {
    return '';
  } else {
    return formatDate(parsed, 'en');
  }
};

export const earlyReturn = () => {
  const date = parseTimestamp(timestamp);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return formatDate(date, 'en');
};

export const globalEarlyReturn = () => {
  const date = parseTimestamp(timestamp);
  if (!Number.isFinite(date.getTime())) {
    throw new Error('invalid');
  }
  return formatClockTime(date, 'en');
};

export const globalNegatedGuard = () => {
  const date = parseTimestamp(timestamp);
  if (isNaN(date.getTime())) {
    return '';
  }
  return formatDate(date, 'en');
};

export const globalIsFiniteGuard = () => {
  const date = parseTimestamp(timestamp);
  if (!isFinite(date.getTime())) {
    return '';
  }
  return formatDate(date, 'en');
};

export const logicalAnd = Number.isFinite(parsed.getTime()) && formatDate(parsed, 'en');

export const logicalOr = Number.isNaN(parsed.getTime()) || formatDate(parsed, 'en') === '';

export const booleanGuardVariable = () => {
  const hasTime = !Number.isNaN(parsed.getTime());
  return hasTime ? formatDate(parsed, 'en') : '';
};

export const booleanGuardEarlyReturn = () => {
  const date = parseTimestamp(timestamp);
  const valid = Number.isFinite(date.getTime());
  if (!valid) {
    return '';
  }
  return formatClockTime(date, 'en');
};

export const tryCatchWrapped = () => {
  try {
    return formatDate(parseTimestamp(timestamp), 'en');
  } catch {
    return '';
  }
};

export const tryCatchDateTimeFormat = () => {
  try {
    return new Intl.DateTimeFormat('en').format(parseTimestamp(timestamp));
  } catch {
    return '';
  }
};

export const stringDateGuarded = () => {
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return formatDate(date, 'en');
};

const formatter = dateTimeFormat('en', {});
export const guardedAliasedFormatter = Number.isFinite(parsed.getTime())
  ? formatter.format(parsed)
  : '';

export const currentDate = formatDate(new Date(), 'en');
export const epochDate = formatDate(new Date(epochMs), 'en');
export const numericExpressionDate = formatDate(new Date(epochMs * 1000), 'en');
export const dateOnlyParts = dateTimeFormat('en', {}).formatToParts(new Date(epochMs));
