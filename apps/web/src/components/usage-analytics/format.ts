import { parseISO } from 'date-fns';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { formatDollars, formatLargeNumber } from '@/lib/utils';
import { formatMicrodollars } from '@/lib/admin-utils';
import type { MetricKey } from './types';

export function formatMetric(metric: MetricKey, value: number): string {
  switch (metric) {
    case 'cost':
      return formatDollars(fromMicrodollars(value));
    case 'requests':
      return formatLargeNumber(value);
    case 'tokens':
    case 'inputTokens':
    case 'outputTokens':
      return formatLargeNumber(value);
    case 'errorRate':
    case 'cacheHitRatio':
      return `${(value * 100).toFixed(1)}%`;
    case 'avgLatencyMs':
    case 'avgGenerationTimeMs': {
      if (value >= 1000) {
        return `${(value / 1000).toFixed(2)}s`;
      }
      return `${Math.round(value)}ms`;
    }
    case 'costPerRequest':
      return formatMicrodollars(value, 4);
    case 'tokensPerRequest':
      return Math.round(value).toLocaleString();
    case 'outputInputRatio':
      return `${value.toFixed(2)}x`;
  }
}

export function formatBytes(n: number): string {
  return formatLargeNumber(n);
}

export function formatPercentage(ratio: number, fractionDigits = 1): string {
  return `${(ratio * 100).toFixed(fractionDigits)}%`;
}

export function formatDollarsFromMicrodollars(microdollars: number): string {
  return formatDollars(fromMicrodollars(microdollars));
}

/**
 * Converts a slug or snake/kebab-case identifier into a Title Case label.
 * E.g. `code-review` → `Code Review`, `smoke_mode` → `Smoke Mode`.
 */
export function humanize(value: string): string {
  if (!value) return value;
  return value
    .replace(/[-_]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

const utcDateTimeOptions: Intl.DateTimeFormatOptions = {
  timeZone: 'UTC',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
};
const utcDateTimeFormat = new Intl.DateTimeFormat(undefined, utcDateTimeOptions);
const utcRequestTimeFormat = new Intl.DateTimeFormat(undefined, {
  ...utcDateTimeOptions,
  second: '2-digit',
  fractionalSecondDigits: 3,
});

/** Callers label the time zone in the surrounding text or table header. */
export function formatUtcDateTime(
  iso: string,
  precision: 'minute' | 'millisecond' = 'minute'
): string {
  const formatter = precision === 'millisecond' ? utcRequestTimeFormat : utcDateTimeFormat;
  return formatter.format(parseISO(iso));
}
