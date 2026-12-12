import 'server-only';
import { STS_SECURE_PROXY_FORWARD, type StsEnvironment } from '@kilocode/sts-contracts';
import {
  StsTokenTimeoutError,
  stsServiceTokenWithin,
  stsTokenFailure,
  type StsTokenFailure,
} from '@kilocode/web-shared/lib/sts-service-tokens';

/**
 * How long a cold instance waits for its first forward token. A fresh Vercel instance holds none,
 * and instances start all day, so without a wait the first proxied call of every instance would
 * answer 503 and a release's 5xx check would trip. The wait counts inside the request's upstream
 * duration budget (`UPSTREAM_DURATION_BUDGET_MS` in `upstream-request.ts`), which also covers the
 * provider call. A mint slower than this is rare: the read continues under `waitUntil` and the
 * retry uses its token.
 */
export const SECURE_PROXY_COLD_TOKEN_WAIT_MS = 2000;

export type SecureProxyTokenRead =
  | { kind: 'token'; token: string }
  | { kind: 'not_held' }
  | { kind: 'failed'; failure: StsTokenFailure };

/**
 * The `ai-gateway-secure-proxy:request.forward` token. A held one resolves from memory in
 * microtasks, so a warm instance never waits; a cold instance waits at most
 * `SECURE_PROXY_COLD_TOKEN_WAIT_MS` for one mint, or less when `signal` aborts (the client went
 * away or the request's budget ran out). A bounded read that ends early leaves the client's one
 * in-flight attempt running under its `waitUntil`, so a frozen instance still finishes the mint
 * and the retry reads its token.
 */
export async function secureProxyToken(
  environment: StsEnvironment,
  options: { signal?: AbortSignal } = {}
): Promise<SecureProxyTokenRead> {
  const { signal } = options;
  try {
    const token = await stsServiceTokenWithin(environment, STS_SECURE_PROXY_FORWARD, {
      timeoutMs: SECURE_PROXY_COLD_TOKEN_WAIT_MS,
      signal,
    });
    return { kind: 'token', token };
  } catch (error) {
    // The caller stopped waiting, or the mint did not answer in time: the attempt runs on.
    if (error instanceof StsTokenTimeoutError || signal?.aborted === true) {
      return { kind: 'not_held' };
    }
    return { kind: 'failed', failure: stsTokenFailure(error) };
  }
}
