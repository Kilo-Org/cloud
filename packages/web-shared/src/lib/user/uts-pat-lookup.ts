import 'server-only';
import {
  PatLookupRequestSchema,
  UTS_PAT_LOOKUP_PATH,
  UTS_PAT_LOOKUP_SCOPE,
  type PatLookupBinding,
} from '@kilocode/uts-contracts';

/**
 * The HTTPS side of the PAT lookup: the mint Worker's `/internal/pats/lookup`, which answers only a
 * deployment whose STS workload token names a scope it maps to a PAT target. The verifier's own
 * lookup deadline is passed into every call this module makes — the credential wait, the fetch and
 * the body read — so a hung hop is the verifier's 503 and never the platform's request limit.
 */

/** The STS scope the lookup takes; the mint Worker maps that workload to its one PAT target. */
export const PAT_LOOKUP_TOKEN = { audience: 'uts', scope: UTS_PAT_LOOKUP_SCOPE } as const;

/** Longest answer this transport reads: a found record is a few hundred bytes. */
const MAX_BODY_BYTES = 4_096;

/** `work` bounded by the verifier's deadline: an answer that arrives after `signal` aborts is none. */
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
 * The lookup over HTTPS at the mint Worker's issuer. A non-200 answer is a failed lookup, never a
 * refusal of the credential: the verifier answers it as unavailable. The answer itself is not
 * validated here; the port parses it against the owner's schema once.
 */
export function httpsPatLookup(issuer: string, readToken: () => Promise<string>): PatLookupBinding {
  const url = `${issuer.replace(/\/+$/, '')}${UTS_PAT_LOOKUP_PATH}`;
  return {
    async lookup(hash: string, signal?: AbortSignal): Promise<unknown> {
      const deadline = signal ?? new AbortController().signal;
      // The credential wait and the fetch both run under the verifier's deadline.
      const token = await boundedBy(readToken(), deadline);
      deadline.throwIfAborted();
      const response = await fetch(url, {
        method: 'POST',
        signal: deadline,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(PatLookupRequestSchema.parse({ hash })),
        redirect: 'manual',
        cache: 'no-store',
      });
      if (response.status !== 200) throw new Error(`the PAT lookup answered ${response.status}`);
      // The body read is bounded too: the answer arrives inside the same deadline.
      const text = await boundedBy(response.text(), deadline);
      if (text.length > MAX_BODY_BYTES) throw new Error('the PAT lookup answer is too large');
      return JSON.parse(text) as unknown;
    },
  };
}
