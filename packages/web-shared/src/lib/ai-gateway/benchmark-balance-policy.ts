/**
 * What a balance read must do for one request, decided without touching a database.
 *
 * A benchmark case is special in two ways, and both are money:
 * - `fresh` reads the primary. The same payer may have been debited by an earlier case request
 *   in the same run, and a replica lag would admit the next request on a stale balance.
 * - `noAutoTopUp` never requests the usage funding mode, so no purchase starts on the payer's
 *   behalf.
 *
 * Every other request keeps the existing replica read and usage-funded top-up.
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
