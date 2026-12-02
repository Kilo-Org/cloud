import 'server-only';
import { UTS_AUTHORITY_SCOPE, UTS_INTERNAL_AUDIENCE } from '@kilocode/uts-contracts';
import { z } from 'zod';

const ready = z.strictObject({ outcome: z.literal('ready') });
const READINESS_PATH = '/internal/authority/readiness/';

type Mint = (request: {
  audience: typeof UTS_INTERNAL_AUDIENCE;
  scope: typeof UTS_AUTHORITY_SCOPE;
}) => Promise<string>;

export function createUtsImportReadiness(issuer: string, mint: Mint, fetchImpl = fetch) {
  return readinessRequest('check', issuer, mint, fetchImpl);
}

export function createUtsAuthorityHeartbeat(issuer: string, mint: Mint, fetchImpl = fetch) {
  return readinessRequest('heartbeat', issuer, mint, fetchImpl);
}

function readinessRequest(
  action: 'check' | 'heartbeat',
  issuer: string,
  mint: Mint,
  fetchImpl: typeof fetch
) {
  const url = new URL(READINESS_PATH + action, issuer);
  return async (budget: AbortSignal): Promise<boolean> => {
    const deadline = AbortSignal.any([budget, AbortSignal.timeout(8_000)]);
    if (deadline.aborted) return false;
    const timedOut = Promise.withResolvers<false>();
    const abort = () => timedOut.resolve(false);
    deadline.addEventListener('abort', abort, { once: true });
    try {
      const check = (async () => {
        const token = await mint({ audience: UTS_INTERNAL_AUDIENCE, scope: UTS_AUTHORITY_SCOPE });
        deadline.throwIfAborted();
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: '{}',
          redirect: 'error',
          signal: deadline,
        });
        if (response.status !== 200) {
          await response.body?.cancel();
          return false;
        }
        return ready.safeParse(await response.json()).success;
      })();
      return await Promise.race([timedOut.promise, check]);
    } catch {
      return false;
    } finally {
      deadline.removeEventListener('abort', abort);
    }
  };
}
