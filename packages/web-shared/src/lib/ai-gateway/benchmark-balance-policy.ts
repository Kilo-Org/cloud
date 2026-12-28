/**
 * Only benchmark cases pay the primary-read latency to see earlier committed debits.
 * This cannot see pending queue events. Neither benchmarks nor free models initiate purchases.
 */
export type GatewayBalanceRead = {
  /** Read the primary rather than the replica. */
  fresh: boolean;
  /** Pass `'usage'` to `getBalanceAndOrgSettings` so an auto top-up may be scheduled. */
  fundUsage: boolean;
};

export function gatewayBalanceRead(input: {
  isFreeModel: boolean;
  benchmark: boolean;
}): GatewayBalanceRead {
  if (input.isFreeModel) return { fresh: input.benchmark, fundUsage: false };
  if (input.benchmark) return { fresh: true, fundUsage: false };
  return { fresh: false, fundUsage: true };
}
