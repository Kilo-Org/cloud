import 'server-only';
import {
  UTS_AUTHORITY_SCOPE,
  UTS_INTERNAL_AUDIENCE,
  WebAuthorityHeartbeatAnswerSchema,
  type WebAuthorityHeartbeatRequest,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { readBoundedAuthorityJson } from './web-authority-transport';

const ready = z.strictObject({ outcome: z.literal('ready') });
const READINESS_PATH = '/internal/authority/readiness/';

type Mint = (request: {
  audience: typeof UTS_INTERNAL_AUDIENCE;
  scope: typeof UTS_AUTHORITY_SCOPE;
}) => Promise<string>;

export function createUtsImportReadiness(issuer: string, mint: Mint, fetchImpl = fetch) {
  const post = readinessRequest('check', issuer, mint, fetchImpl);
  return async (signal: AbortSignal) =>
    (await post(
      signal,
      '{}',
      async response =>
        response.status === 200 && ready.safeParse(await readBoundedAuthorityJson(response)).success
    )) === true;
}

export function createUtsAuthorityHeartbeat(issuer: string, mint: Mint, fetchImpl = fetch) {
  const post = readinessRequest('heartbeat', issuer, mint, fetchImpl);
  return (signal: AbortSignal, request: WebAuthorityHeartbeatRequest) =>
    post(signal, JSON.stringify(request), async response => {
      if (response.status !== 200 && response.status !== 409) return undefined;
      const receipt = WebAuthorityHeartbeatAnswerSchema.safeParse(
        await readBoundedAuthorityJson(response)
      ).data;
      if (!receipt) return undefined;
      if (response.status === 409 && !receipt.ready) return 'refused' as const;
      if (
        response.status === 200 &&
        receipt.ready &&
        receipt.accept_by === request.accept_by &&
        receipt.generation === request.generation
      )
        return 'accepted' as const;
      return undefined;
    });
}

function readinessRequest(
  action: 'check' | 'heartbeat',
  issuer: string,
  mint: Mint,
  fetchImpl: typeof fetch
) {
  const url = new URL(READINESS_PATH + action, issuer);
  return async <T>(
    budget: AbortSignal,
    body: string,
    readResponse: (response: Response) => Promise<T>
  ): Promise<T | undefined> => {
    const deadline = AbortSignal.any([budget, AbortSignal.timeout(8_000)]);
    if (deadline.aborted) return undefined;
    const timedOut = Promise.withResolvers<undefined>();
    const abort = () => timedOut.resolve(undefined);
    deadline.addEventListener('abort', abort, { once: true });
    try {
      const check = (async () => {
        const token = await mint({ audience: UTS_INTERNAL_AUDIENCE, scope: UTS_AUTHORITY_SCOPE });
        deadline.throwIfAborted();
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body,
          redirect: 'error',
          signal: deadline,
        });
        try {
          return await readResponse(response);
        } finally {
          if (!response.bodyUsed) await response.body?.cancel();
        }
      })();
      // A timeout leaves `check` unfinished, so its rejection must stay handled.
      void check.catch(() => undefined);
      return await Promise.race([timedOut.promise, check]);
    } catch {
      return undefined;
    } finally {
      deadline.removeEventListener('abort', abort);
    }
  };
}
