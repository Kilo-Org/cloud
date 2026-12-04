import 'server-only';
import { UtsPatLookupResultSchema, type PatLookupBinding } from '@kilocode/uts-contracts';
import type { PatConfig, PatLookupResult } from '@kilocode/verify';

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
