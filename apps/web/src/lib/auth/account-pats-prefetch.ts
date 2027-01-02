import {
  listPatsForRender,
  type CredentialIssuanceAuth,
} from '@kilocode/web-shared/lib/uts-bff/credential-management';
import type { CredentialRow } from '@kilocode/web-shared/lib/uts-bff/credential-wire';

export const ACCOUNT_PATS_PREFETCH_TIMEOUT_MS = 1_500;

export type PrefetchedAccountPats = {
  keys: CredentialRow[];
  fetchedAt: number;
};

/**
 * Load the personal access token list during server rendering, waiting up to `timeoutMs` (default
 * `ACCOUNT_PATS_PREFETCH_TIMEOUT_MS`, 1.5 s). On timeout the in-flight read is aborted and `null`
 * is returned. On failure or a missing `sessionRef`, `null` is returned without seeding an error
 * state so the card loads on the client instead.
 */
export async function prefetchAccountPats({
  userId,
  auth,
  sessionRef,
  cookieHeader,
  timeoutMs = ACCOUNT_PATS_PREFETCH_TIMEOUT_MS,
}: {
  userId: string;
  auth: CredentialIssuanceAuth;
  sessionRef: string | null;
  cookieHeader: string | null;
  timeoutMs?: number;
}): Promise<PrefetchedAccountPats | null> {
  if (sessionRef === null) return null;
  const controller = new AbortController();
  const timedOut = Promise.withResolvers<null>();
  const timer = setTimeout(() => {
    // Signal the losing prefetch so its in-flight reads stop instead of retaining state.
    controller.abort();
    timedOut.resolve(null);
  }, timeoutMs);
  try {
    const keys = await Promise.race([
      listPatsForRender({ userId, auth, sessionRef, cookieHeader, signal: controller.signal }),
      timedOut.promise,
    ]);
    if (controller.signal.aborted || keys === null) return null;
    return { keys, fetchedAt: Date.now() };
  } catch {
    // Non-fatal: the client card fetches on its own.
    return null;
  } finally {
    clearTimeout(timer);
  }
}
