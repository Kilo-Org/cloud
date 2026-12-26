import { timestampMs } from '../utils';

export type CreditExpiryBlock = {
  balance_mUsd: number;
  expiry_date: string | null;
};

export type NextCreditExpiry = {
  balanceMicrodollars: number;
  expiryDate: string;
  timestamp: number;
};

/**
 * Select the next positive credit expiry at or after `now`, summing the
 * balances of every block that expires at that earliest future timestamp.
 */
export function getNextCreditExpiry(
  creditBlocks: readonly CreditExpiryBlock[],
  now = Date.now()
): NextCreditExpiry | undefined {
  let earliest: number | undefined;
  let balanceMicrodollars = 0;
  let expiryDate = '';
  for (const block of creditBlocks) {
    if (block.expiry_date === null || block.balance_mUsd <= 0) {
      continue;
    }
    const timestamp = timestampMs(block.expiry_date);
    if (timestamp === null || timestamp <= now) {
      continue;
    }
    if (earliest === undefined || timestamp < earliest) {
      earliest = timestamp;
      balanceMicrodollars = block.balance_mUsd;
      expiryDate = block.expiry_date;
    } else if (timestamp === earliest) {
      balanceMicrodollars += block.balance_mUsd;
    }
  }
  return earliest === undefined
    ? undefined
    : { balanceMicrodollars, expiryDate, timestamp: earliest };
}
