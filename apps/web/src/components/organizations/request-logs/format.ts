import { fromMicrodollars } from '@kilocode/app-shared/utils';

const usdFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export function formatMicrodollarsAsUsd(microdollars: number): string {
  return usdFormatter.format(fromMicrodollars(microdollars));
}

export function formatCandidateCostUsd(usd: number): string {
  if (usd > 0 && usd < 0.0000005) return '<$0.000001';
  return usdFormatter.format(usd);
}

export function formatRequestTime(isoTimestamp: string): string {
  return timeFormatter.format(new Date(isoTimestamp));
}

export function formatCount(value: number): string {
  return value.toLocaleString();
}

export const ABSENT = '—';

export function formatDurationMs(milliseconds: number | null): string {
  if (milliseconds === null) return ABSENT;
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`;
  return `${(milliseconds / 1000).toFixed(2)} s`;
}
