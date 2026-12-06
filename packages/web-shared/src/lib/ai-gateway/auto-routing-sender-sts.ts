import 'server-only';
import type { StsEnvironment } from '@kilocode/sts-contracts';
import {
  stsServiceTokenWithin,
  stsTokenFailure,
  type StsTokenFailure,
} from '@kilocode/web-shared/lib/sts-service-tokens';
import type { AutoRoutingSenderRoute } from './auto-routing-sender';
import { AUTO_ROUTING_SENDER_SCOPES } from './auto-routing-sender-scopes';

/**
 * The STS side of the AI Gateway's auto-routing switches set to `sts`
 * (`auto-routing-gateway-sender.ts`). That module imports this one only for an STS send, so a
 * `legacy` deployment never loads it.
 */

export type AutoRoutingTokenRead =
  | { kind: 'token'; token: string }
  | { kind: 'deadline' }
  | { kind: 'failed'; failure: StsTokenFailure };

/**
 * The route's token from the process's shared token client: a held one resolves from memory in
 * microtasks; otherwise the read joins the client's one mint for the scope and waits until
 * `signal` aborts. A read that ends early leaves the client's in-flight attempt under its
 * `waitUntil`, so a frozen instance still finishes the mint and a later request reads its token.
 */
export async function autoRoutingSenderToken(
  environment: StsEnvironment,
  route: AutoRoutingSenderRoute,
  signal?: AbortSignal
): Promise<AutoRoutingTokenRead> {
  try {
    const token = await stsServiceTokenWithin(environment, AUTO_ROUTING_SENDER_SCOPES[route], {
      signal,
    });
    return { kind: 'token', token };
  } catch (error) {
    if (signal?.aborted === true) return { kind: 'deadline' };
    return { kind: 'failed', failure: stsTokenFailure(error) };
  }
}
