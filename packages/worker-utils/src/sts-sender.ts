import {
  ServiceTokenError,
  workerServiceTokensFor,
  type MintBinding,
  type ServiceTokenReadOptions,
  type ServiceTokenRequest,
  type ServiceTokensExecutionContext,
  type WorkerServiceTokensOptions,
} from '@kilocode/service-token-client';
import type { BundleRequest, BundleResult } from '@kilocode/sts-contracts';
import { z } from 'zod';

export { WORKER_ATTEMPT_TIMEOUT_MS } from '@kilocode/service-token-client';

/**
 * The one `STS` service binding a Worker holds, typed with both of its RPC surfaces: the bundle
 * reader of `@kilocode/secrets-client`'s `BundleBinding` and the token minter of `MintBinding`.
 * They name the same `SecretsBroker` entrypoint, so a Worker declares the binding once instead of
 * casting between the two shapes.
 */
export type StsBinding = MintBinding & {
  getBundle(request: BundleRequest, proof: string): Promise<BundleResult>;
};

/** The `waitUntil` surface every Hono request's `executionCtx` exposes. */
export type HonoExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
};

/**
 * Hono's `executionCtx` getter throws outside a request context, which is how unit tests call a
 * route. A missing context only costs the `waitUntil` keep-alive a renewal or revalidation would
 * have; it never changes which credential a read returns.
 */
export function honoExecutionCtx<T extends HonoExecutionContext>(c: {
  executionCtx: T;
}): T | undefined {
  try {
    const ctx = c.executionCtx;
    // A test harness may pass an empty object as the third `fetch` argument; only a context that
    // can keep work alive is usable, and a missing keep-alive never changes a credential read.
    return typeof ctx?.waitUntil === 'function' ? ctx : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The credential switch of a Worker's outbound edge that moves from a shared secret to an STS
 * service token (design 6.5, decision D59). The exact lowercase values are `legacy` and `sts`:
 * - unset, empty or `legacy`: the shared credential the edge sent before its switch existed;
 * - `sts`: only an STS token for the receiver's audience and the edge's scope, in
 *   `Authorization: Bearer`, minted over the `STS` binding and sent only to the receiver's
 *   production origin; never the shared credential, and no return to it without a token.
 * Any other value sends nothing. A receiver accepts STS before its senders set `sts`; rollback is
 * unsetting the switch.
 */
export const SenderAuthSchema = z.preprocess(
  value => (value === '' ? undefined : value),
  z.enum(['legacy', 'sts']).default('legacy')
);

export type SenderAuth = z.infer<typeof SenderAuthSchema>;

/** The switch's mode, or `null` for a value that sends nothing. */
export function senderAuth(value: string | undefined): SenderAuth | null {
  const parsed = SenderAuthSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type StsTokenUnavailableReason =
  | 'sts_binding_missing'
  | 'token_unavailable'
  | 'token_denied';

export type StsTokenRead =
  | { kind: 'token'; token: string }
  | {
      kind: 'unavailable';
      reason: StsTokenUnavailableReason;
      deniedReason?: ServiceTokenError['deniedReason'];
      /** STS's hint for a retryable `token_unavailable`. */
      retryAfterSeconds?: number;
      /** The error's name for a failure STS did not classify; never its message. */
      errorName?: string;
    };

/**
 * The token for `request`: held, or one mint over the binding within the client's attempt timeout
 * and backoff. `ctx` is the invocation (Worker request, queue batch or Durable Object): a renewal
 * runs under its `waitUntil`. Never throws and never carries a token in its failure.
 */
export async function readStsToken(
  binding: MintBinding | undefined,
  request: ServiceTokenRequest,
  ctx: ServiceTokensExecutionContext | undefined,
  options: ServiceTokenReadOptions & WorkerServiceTokensOptions
): Promise<StsTokenRead> {
  if (binding === undefined) return { kind: 'unavailable', reason: 'sts_binding_missing' };
  try {
    return {
      kind: 'token',
      token: await workerServiceTokensFor(binding, { brokerProof: options.brokerProof }).get(
        request,
        ctx,
        options
      ),
    };
  } catch (error) {
    if (error instanceof ServiceTokenError && error.reason === 'denied') {
      return { kind: 'unavailable', reason: 'token_denied', deniedReason: error.deniedReason };
    }
    if (error instanceof ServiceTokenError) {
      return {
        kind: 'unavailable',
        reason: 'token_unavailable',
        ...(error.retryAfterSeconds === undefined
          ? {}
          : { retryAfterSeconds: error.retryAfterSeconds }),
      };
    }
    return {
      kind: 'unavailable',
      reason: 'token_unavailable',
      errorName: error instanceof Error ? error.name : typeof error,
    };
  }
}
