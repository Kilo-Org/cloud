import { CONTROL_PLANE_DEADLINE_MS } from '@kilocode/event-service';

/**
 * Total budget for one `/connect-ticket` mint: the bearer's pepper read through
 * Hyperdrive (`authenticateToken`) plus the warm shard Durable Object mint
 * (`mintConnectionTicket`). Strictly below the client's
 * `CONTROL_PLANE_DEADLINE_MS` (15s) because the client gives up there, and
 * below the gateway's own budget: a mint that outlives either is a 504 with no
 * server-side attribution. The Hyperdrive read is bounded on its own
 * (`connectionTimeoutMillis: 2_000, query_timeout: 2_000` in the shared token
 * verifier) and every ticket targets a warm named shard Durable Object,
 * so they share one deadline. On expiry the
 * route answers with its retryable mint-failure response, which the client
 * already treats as a reconnect-and-retry
 * (packages/event-service/src/client.ts).
 *
 * Lives in this module instead of the Worker entry because workerd treats every
 * named export of `src/index.ts` as a Durable Object or ExportedHandler.
 * Exporting a number from the entry fails boot with
 * "Incorrect type for map entry 'TICKET_MINT_BUDGET_MS'".
 */
export const TICKET_MINT_BUDGET_MS = 8_000;

/**
 * Effective budget for one mint. `undefined` (every deployed Worker: the var
 * is in no wrangler config) and any value that is not a positive integer
 * below the client deadline resolve to the production budget. Tests bind a
 * short budget so deadline expiry does not cost the real 8s per case; the
 * production value stays covered by the budget assertions in the suite.
 */
export function resolveTicketMintBudgetMs(override: string | undefined): number {
  if (override === undefined || override === '') return TICKET_MINT_BUDGET_MS;
  const parsed = Number(override);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed >= CONTROL_PLANE_DEADLINE_MS) {
    return TICKET_MINT_BUDGET_MS;
  }
  return parsed;
}
