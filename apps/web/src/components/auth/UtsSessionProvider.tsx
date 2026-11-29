'use client';

import { useCallback, useEffect, useMemo, type PropsWithChildren } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Session } from 'next-auth';
import { SessionContext } from 'next-auth/react';
import { z } from 'zod';
import { isPeerSignOutNotice, retryAfterSeconds } from '@/lib/auth/browser-sign-out';

/**
 * The session provider of a deployment with `UTS_BROWSER_SESSIONS` on. It fills NextAuth's own
 * `SessionContext`, so every `useSession` caller shows the session the server decides for either
 * family (`/api/auth/uts/session`) and NextAuth's client never runs: nothing calls
 * `/api/auth/session`, so no NextAuth cookie is renewed. A check the server could not make keeps
 * the identity already shown (or stays `loading` before the first answer), never signs the page
 * out, and checks again after its `Retry-After`. A sign-out another tab of this origin announces
 * checks at once, however fresh the last answer is, replacing a check already in flight.
 */

const SESSION_PATH = '/api/auth/uts/session';
const QUERY_KEY = ['browser-session'] as const;
/** When the server names no `Retry-After`, and the most a named one may delay a check. */
const DEFAULT_RETRY_SECONDS = 5;
const MAX_RETRY_SECONDS = 60;

const SessionSchema = z.object({
  user: z.object({
    id: z.string(),
    // A NextAuth token may hold no name or email; `useSession` callers read them as strings.
    name: z.string().catch(''),
    email: z.string().catch(''),
    image: z.string().nullable(),
  }),
  expires: z.string(),
  kiloUserId: z.string(),
  isAdmin: z.boolean(),
  isNewUser: z.boolean(),
});

const AnswerSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('signed_in'), session: SessionSchema }),
  z.object({ status: z.enum(['signed_out', 'ended', 'refused']) }),
]);

/** `signed_out` covers an ended session and a refused account: the page has no identity to show. */
export type BrowserSessionCheck =
  | { kind: 'signed_in'; session: Session }
  | { kind: 'signed_out' }
  | { kind: 'unavailable'; retryAfterSeconds: number | null; session: Session | null };

/**
 * One check of the browser's session. Only an answer the server gave for the session itself moves
 * the page to signed out; an unavailable, unreadable or failed answer keeps `previous`'s identity.
 */
export async function checkBrowserSession(
  previous: BrowserSessionCheck | undefined,
  fetchImpl: typeof fetch = fetch
): Promise<BrowserSessionCheck> {
  const unavailable = (seconds: number | null): BrowserSessionCheck => ({
    kind: 'unavailable',
    retryAfterSeconds: seconds,
    session: previous === undefined || previous.kind === 'signed_out' ? null : previous.session,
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
  return { kind: 'signed_in', session: answer.data.session };
}

function retryDelayMs(check: BrowserSessionCheck | undefined): number | false {
  if (check?.kind !== 'unavailable') return false;
  const seconds = check.retryAfterSeconds ?? DEFAULT_RETRY_SECONDS;
  return Math.min(Math.max(seconds, 1), MAX_RETRY_SECONDS) * 1000;
}

export function UtsSessionProvider({ children }: PropsWithChildren) {
  const queryClient = useQueryClient();
  const { data: check, refetch } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: ({ signal }) =>
      checkBrowserSession(queryClient.getQueryData<BrowserSessionCheck>(QUERY_KEY), (input, init) =>
        fetch(input, { ...init, signal })
      ),
    retry: false,
    refetchInterval: query => retryDelayMs(query.state.data),
  });

  useEffect(() => {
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
  }, [queryClient, refetch]);

  const update = useCallback(async () => {
    const { data } = await refetch();
    return data === undefined || data.kind === 'signed_out' ? null : data.session;
  }, [refetch]);

  const value = useMemo(() => {
    const session = check === undefined || check.kind === 'signed_out' ? null : check.session;
    if (session !== null) return { status: 'authenticated' as const, data: session, update };
    return {
      status: check?.kind === 'signed_out' ? ('unauthenticated' as const) : ('loading' as const),
      data: null,
      update,
    };
  }, [check, update]);

  return (
    <SessionContext.Provider value={value}>
      {check?.kind === 'unavailable' && (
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
      {children}
    </SessionContext.Provider>
  );
}
