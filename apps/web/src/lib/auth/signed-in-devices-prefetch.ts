import type { QueryClient } from '@tanstack/react-query';
import {
  listSignedInDevicesForRender,
  type CredentialIssuanceAuth,
} from '@kilocode/web-shared/lib/uts-bff/credential-management';
import {
  SIGNED_IN_DEVICES_PREFETCH_TIMEOUT_MS,
  signedInDevicesQueryKey,
} from '@/lib/auth/signed-in-devices-query';

/**
 * Seed the signed-in devices list during server rendering. A slow or failed prefetch never blocks
 * the page and never seeds an error state: the card loads on the client instead.
 */
export async function prefetchSignedInDevices(
  queryClient: QueryClient,
  {
    userId,
    auth,
    sessionRef,
    cookieHeader,
    timeoutMs = SIGNED_IN_DEVICES_PREFETCH_TIMEOUT_MS,
  }: {
    userId: string;
    auth: CredentialIssuanceAuth;
    sessionRef: string | null;
    cookieHeader: string | null;
    timeoutMs?: number;
  }
): Promise<void> {
  if (sessionRef === null) return;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const prefetch = (async () => {
      const data = await listSignedInDevicesForRender({
        userId,
        auth,
        sessionRef,
        cookieHeader,
        signal: controller.signal,
      });
      if (controller.signal.aborted || data === null) return;
      queryClient.setQueryData(signedInDevicesQueryKey(sessionRef), data);
    })();
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          // Signal the losing prefetch so its in-flight reads stop instead of retaining state.
          controller.abort();
          resolve();
        }, timeoutMs);
      }),
    ]);
  } catch {
    // Non-fatal: the client card fetches and retries on its own.
  } finally {
    clearTimeout(timer);
  }
}
