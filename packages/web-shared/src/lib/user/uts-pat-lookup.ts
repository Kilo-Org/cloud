import 'server-only';
import {
  PatLookupRequestSchema,
  UTS_PAT_LOOKUP_PATH,
  type PatLookupBinding,
} from '@kilocode/uts-contracts';

/**
 * The HTTPS side of the PAT lookup: the mint Worker's `/internal/pats/lookup`, which answers only a
 * deployment whose STS workload token names a scope it maps to a PAT target. The verifier's own
 * lookup deadline is passed into every call this module makes — the credential wait, the fetch and
 * the body read — so a hung hop is the verifier's 503 and never the platform's request limit.
 *
 * The route answers a lookup at three statuses, each naming one status of the answer: `200` for a
 * found or missing PAT, `429` while its rate limit holds, and `503` while the store or this
 * deployment's config is unavailable. The `Retry-After` time travels in the answer, so a 60-second
 * unprovisioned hint reaches the verifier instead of being flattened into a generic failure. Every
 * other status fails the lookup without reading its body.
 */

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

/** The answer statuses the route may send at `status`, or null when it sends no lookup answer. */
function answerStatuses(status: number): readonly string[] | null {
  switch (status) {
    case 200:
      return ['found', 'not_found'];
    case 429:
      return ['rate_limited'];
    case 503:
      return ['unavailable'];
    default:
      return null;
  }
}

/**
 * The whole body as text, counted in bytes as it streams: past `MAX_BODY_BYTES` the read stops and
 * the body is cancelled, so neither a lying nor a missing `Content-Length` can grow it. Only the
 * bounded bytes are decoded.
 */
async function boundedBody(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await boundedBy(reader.read(), signal);
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) throw new Error('the PAT lookup answer is too large');
      chunks.push(value);
    }
  } finally {
    // Cancellation is cleanup, never a wait: a stream whose cancel never settles must not hold the
    // lookup past its deadline. The rejection handler keeps that promise from surfacing.
    void reader.cancel().catch(() => undefined);
  }
  const bounded = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bounded.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bounded);
}

/**
 * The lookup over HTTPS at the mint Worker's issuer. A status outside the contract's three is a
 * failed lookup, never a refusal of the credential; the verifier answers either as unavailable. The
 * answer itself is not validated here beyond its status; the port parses it against the owner's
 * schema once.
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
      const statuses = answerStatuses(response.status);
      if (statuses === null) {
        // The body of a status this transport does not read is cancelled without being awaited.
        void response.body?.cancel().catch(() => undefined);
        throw new Error(`the PAT lookup answered ${response.status}`);
      }
      // The body read is counted in bytes and runs inside the same deadline.
      const answer: unknown = JSON.parse(await boundedBody(response, deadline));
      const status =
        typeof answer === 'object' && answer !== null && 'status' in answer
          ? answer.status
          : undefined;
      if (typeof status !== 'string' || !statuses.includes(status)) {
        throw new Error(`the PAT lookup answered ${response.status} for ${String(status)}`);
      }
      return answer;
    },
  };
}
