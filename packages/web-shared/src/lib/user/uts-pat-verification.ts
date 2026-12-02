import 'server-only';
import { UtsPatLookupResultSchema, type PatLookupBinding } from '@kilocode/uts-contracts';
import type { PatConfig, PatLookupResult } from '@kilocode/verify';

/**
 * The PAT side of a web receiver: `@kilocode/verify`'s `PatConfig` over the mint Worker's
 * hash-only lookup (`PatLookupBinding`). A receiver builds this at module scope, so one port serves
 * every request of the instance and its PAT cache is the instance's own.
 *
 * The port answers `null` whenever this receiver does not accept PATs, which is the default of
 * `UTS_PAT_ACCEPT`: the verifier is built without a PAT port and refuses every PAT with 401
 * `pat_not_accepted` before any key-set, feed or lookup read. The client that talks to the mint
 * Worker ships unconditionally; this switch is the server receiver's own admission.
 */

/** The receiver's closed set of `UTS_PAT_ACCEPT` values: only `on` attaches the PAT port. */
export const UTS_PAT_ACCEPT_ENV = 'UTS_PAT_ACCEPT';

/** Whether this receiver accepts PATs. Unset, empty or any other value keeps it refusing them. */
export function utsPatAcceptEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return env[UTS_PAT_ACCEPT_ENV] === 'on';
}

/** The name each receiver signs its cache entries under; a PAT cache is per workload. */
export const WEB_PAT_WORKLOAD = 'web';
export const GATEWAY_PAT_WORKLOAD = 'ai-gateway';

/**
 * The lookup port of `@kilocode/verify` over a binding. The verifier's own deadline reaches the
 * binding, so the HTTPS transport bounds its credential wait, fetch and body read by it. The answer
 * crosses a deploy boundary, so it is parsed against the owner's schema before use: an answer
 * outside it is a rejected lookup, which the verifier answers as unavailable rather than as a
 * refusal of the credential.
 */
export function utsPatLookupPort(lookup: PatLookupBinding): PatConfig['lookup'] {
  return async (hash, signal): Promise<PatLookupResult> => {
    signal.throwIfAborted();
    const answer = await lookup.lookup(hash, signal);
    return UtsPatLookupResultSchema.parse(answer);
  };
}

/**
 * The verifier's PAT config for one receiver, or `null` when it holds no lookup or does not accept
 * PATs. `accept` is the receiver's own admission (`utsPatAcceptEnabled`), read at its module scope;
 * keeping it a parameter leaves this function pure. Without a shared cache and its keys the port
 * keeps the per-instance entry only (60 s positive, 30 s negative, and the feed revokes a cached PAT
 * on its next use).
 */
export function utsPatConfig(
  lookup: PatLookupBinding | null,
  workload: string,
  accept: boolean
): PatConfig | null {
  if (lookup === null || !accept) return null;
  return { workload, lookup: utsPatLookupPort(lookup) };
}
