import { formatMicrodollars } from '@/lib/admin-utils';

const EXPIRY_TIMESTAMP_FORMATTER = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'UTC',
  timeZoneName: 'short',
});

export function formatSignedCreditAmount(amount_mUsd: number): string {
  const amount = formatMicrodollars(Math.abs(amount_mUsd));
  return amount_mUsd < 0 ? `-${amount}` : `+${amount}`;
}

export function formatExpiryTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return EXPIRY_TIMESTAMP_FORMATTER.format(date);
}
