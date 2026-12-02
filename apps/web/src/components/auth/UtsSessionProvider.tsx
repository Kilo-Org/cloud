'use client';

import { createContext, useContext, useEffect, type PropsWithChildren } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useUser } from '@/hooks/useUser';
import type { ClientUser } from '@/lib/user/client-user';
import { z } from 'zod';
import {
  BrowserSessionModeContext,
  isPeerSignOutNotice,
  retryAfterSeconds,
} from '@/lib/auth/browser-sign-out';

const SESSION_PATH = '/api/auth/uts/session';
const QUERY_KEY = ['browser-session'] as const;
/** When the server names no `Retry-After`, and the most a named one may delay a check. */
const DEFAULT_RETRY_SECONDS = 5;
const MAX_RETRY_SECONDS = 60;

const SignedInSchema = z.object({
  status: z.literal('signed_in'),
  family: z.enum(['uts', 'nextauth']),
  expires: z.iso.datetime(),
  isNewUser: z.boolean(),
});

type SignedInStatus = z.infer<typeof SignedInSchema>;
type BrowserStatusAttempt = {
  check: BrowserSessionCheck;
  attempt: string;
};

type UtsBrowserStatus = {
  status: 'authenticated' | 'unauthenticated' | 'loading';
  family: SignedInStatus['family'] | null;
  isNewUser: boolean;
  viewerAttempt: string | null;
};

const UtsBrowserStatusContext = createContext<UtsBrowserStatus | null>(null);
const UtsBrowserViewerContext = createContext<ClientUser | null>(null);

export function useUtsBrowserStatus() {
  return useContext(UtsBrowserStatusContext);
}

export function useBrowserStatus() {
  return useUtsBrowserStatus()?.status ?? 'loading';
}

export function useBrowserViewer() {
  const uts = useUtsBrowserStatus();
  const viewer = useContext(UtsBrowserViewerContext);
  if (uts !== null) {
    return {
      status: uts.status,
      identityPending: viewer === null,
      id: viewer?.id,
      kiloUserId: viewer?.id,
      name: viewer?.google_user_name,
      email: viewer?.google_user_email,
      isAdmin: uts.family === 'nextauth' && viewer?.is_admin === true,
      family: uts.family,
      hasStaffRole: viewer?.is_admin === true,
      isNewUser: uts.isNewUser,
    };
  }
  return {
    status: 'loading' as const,
    identityPending: false,
    id: undefined,
    kiloUserId: undefined,
    name: undefined,
    email: undefined,
    isAdmin: false,
    family: null,
    hasStaffRole: false,
    isNewUser: false,
  };
}

const AnswerSchema = z.discriminatedUnion('status', [
  SignedInSchema,
  z.object({ status: z.enum(['signed_out', 'ended', 'refused']) }),
]);

export type BrowserSessionCheck =
  | { kind: 'signed_in'; signedIn: SignedInStatus }
  | { kind: 'signed_out' }
  | { kind: 'unavailable'; retryAfterSeconds: number | null; signedIn: SignedInStatus | null };

/**
 * One check of the browser's session. Only an answer the server gave for the session itself moves
 * the page to signed out; an unavailable, unreadable or failed answer keeps the last known status.
 */
export async function checkBrowserSession(
  previous: BrowserSessionCheck | undefined,
  fetchImpl: typeof fetch = fetch
): Promise<BrowserSessionCheck> {
  const unavailable = (seconds: number | null): BrowserSessionCheck => ({
    kind: 'unavailable',
    retryAfterSeconds: seconds,
    signedIn: previous === undefined || previous.kind === 'signed_out' ? null : previous.signedIn,
  });
  let response: Response;
  try {
    response = await fetchImpl(SESSION_PATH, { cache: 'no-store' });
  } catch {
    return unavailable(null);
  }
  if (response.status === 503) return unavailable(retryAfterSeconds(response));
  if (response.status !== 200 && response.status !== 401 && response.status !== 403) {
    return unavailable(null);
  }
  const answer = AnswerSchema.safeParse(await response.json().catch(() => null));
  if (!answer.success) return unavailable(null);
  if (answer.data.status !== 'signed_in') return { kind: 'signed_out' };
  return response.status === 200 ? { kind: 'signed_in', signedIn: answer.data } : unavailable(null);
}

function retryDelayMs(check: BrowserSessionCheck | undefined): number | false {
  if (check?.kind !== 'unavailable') return false;
  const seconds = check.retryAfterSeconds ?? DEFAULT_RETRY_SECONDS;
  return Math.min(Math.max(seconds, 1), MAX_RETRY_SECONDS) * 1000;
}

export function UtsSessionProvider({
  children,
  served = true,
}: PropsWithChildren<{ served?: boolean }>) {
  const queryClient = useQueryClient();
  const { data, fetchStatus, refetch } = useQuery({
    queryKey: QUERY_KEY,
    enabled: served,
    queryFn: async ({ signal }): Promise<BrowserStatusAttempt> => ({
      check: await checkBrowserSession(
        queryClient.getQueryData<BrowserStatusAttempt>(QUERY_KEY)?.check,
        (input, init) => fetch(input, { ...init, signal })
      ),
      attempt: crypto.randomUUID(),
    }),
    retry: false,
    refetchInterval: query => retryDelayMs(query.state.data?.check),
  });

  useEffect(() => {
    if (!served) return;
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      // TanStack's `Query.fetch` reuses an in-flight request while the query has no data, so
      // `refetch()` alone would drop this check until the mount answer arrived. Cancel the exact
      // query first: that ends the in-flight retryer (and aborts its request through the signal
      // above), so the check below always issues its own request. `cancelQueries` cancels
      // synchronously, so the refetch after it already sees an idle query.
      void queryClient.cancelQueries({ queryKey: QUERY_KEY, exact: true });
      void refetch();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [served, queryClient, refetch]);

  const check = data?.check;
  const signedIn = check?.kind === 'signed_out' ? null : (check?.signedIn ?? null);
  const value: UtsBrowserStatus = {
    status: !served
      ? 'unauthenticated'
      : signedIn !== null
        ? 'authenticated'
        : check?.kind === 'signed_out'
          ? 'unauthenticated'
          : 'loading',
    family: signedIn?.family ?? null,
    isNewUser: signedIn?.isNewUser === true,
    viewerAttempt:
      check?.kind === 'signed_in' && fetchStatus === 'idle' ? (data?.attempt ?? null) : null,
  };
  const viewer = useUser(served ? value.viewerAttempt : null);

  return (
    <BrowserSessionModeContext.Provider value="uts">
      <UtsBrowserStatusContext.Provider value={value}>
        {served && check?.kind === 'unavailable' && (
          <div
            role="status"
            className="bg-muted text-foreground flex items-center justify-center gap-3 px-4 py-2 text-sm"
          >
            <span>We couldn&apos;t check your sign-in. Nothing was signed out.</span>
            <button type="button" className="underline" onClick={() => void refetch()}>
              Try again
            </button>
          </div>
        )}
        <UtsBrowserViewerContext.Provider
          value={!served || value.viewerAttempt === null ? null : (viewer.data ?? null)}
        >
          {children}
        </UtsBrowserViewerContext.Provider>
      </UtsBrowserStatusContext.Provider>
    </BrowserSessionModeContext.Provider>
  );
}
