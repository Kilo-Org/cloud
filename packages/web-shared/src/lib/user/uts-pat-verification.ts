import 'server-only';
import { UtsPatLookupResultSchema, type PatLookupBinding } from '@kilocode/uts-contracts';
import type { PatConfig, PatLookupResult } from '@kilocode/verify';

/**
 * The PAT side of a web receiver: `@kilocode/verify`'s `PatConfig` over the mint Worker's
 * hash-only lookup (`PatLookupBinding`). A receiver builds this at module scope, so one port serves
 * every request of the instance and its PAT cache is the instance's own.
 *
 * The port answers `null` whenever the deployment holds no binding, which is the state of both web
 * receivers today: the mint Worker serves the lookup as a Workers named entrypoint and lists the
 * Workers that may call it, and no HTTPS route exists for a Vercel deployment. A verifier without
 * the port refuses every PAT with 401 `pat_not_accepted` before any lookup, so a deployment can
 * never admit a PAT by omission.
 */

/** The name each receiver signs its cache entries under; a PAT cache is per workload. */
export const WEB_PAT_WORKLOAD = 'web';
export const GATEWAY_PAT_WORKLOAD = 'ai-gateway';

/**
 * `work` bounded by the verifier's own deadline: an answer that arrives after `signal` aborts is
 * no answer. The losing promise keeps its handlers, so a late rejection never surfaces.
 */
async function boundedBy<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * The lookup port of `@kilocode/verify` over a binding. The answer crosses a deploy boundary, so
 * it is parsed against the owner's schema before use: an answer outside it is a rejected lookup,
 * which the verifier answers as unavailable rather than as a refusal of the credential. The call
 * runs under the verifier's deadline, so a hung transport is its 503 and not the platform's limit.
 */
export function utsPatLookupPort(lookup: PatLookupBinding): PatConfig['lookup'] {
  return async (hash, signal): Promise<PatLookupResult> => {
    const answer = await boundedBy(lookup.lookup(hash), signal);
    return UtsPatLookupResultSchema.parse(answer);
  };
}

/**
 * The verifier's PAT config for one receiver, or `null` when this deployment holds no lookup.
 * Without a shared cache and its keys the port keeps the per-instance entry only (60 s positive,
 * 30 s negative, and the feed revokes a cached PAT on its next use).
 */
export function utsPatConfig(lookup: PatLookupBinding | null, workload: string): PatConfig | null {
  if (lookup === null) return null;
  return { workload, lookup: utsPatLookupPort(lookup) };
}
