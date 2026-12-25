'use client';

import { createContext, useCallback, useContext, useRef } from 'react';
import { signOut } from 'next-auth/react';
import { toast } from 'sonner';
import { z } from 'zod';
import { LOCAL_SIGN_OUT_SCOPE, SIGN_OUT_SCOPE_PARAM } from '@/lib/auth/sign-out-scope';

/**
 * The session family of this deployment's browser pages, as the root layout decides it from
 * `utsBrowserSessionEnvironment()`: `nextauth`, NextAuth's own client on unregistered deployments;
 * `uts`, the session the server decides for either family, which never renews a NextAuth cookie.
 */
export type BrowserSessionMode = 'nextauth' | 'uts' | 'unresolved';

export const BrowserSessionModeContext = createContext<BrowserSessionMode>('nextauth');

export function useBrowserSessionMode(): BrowserSessionMode {
  return useContext(BrowserSessionModeContext);
}

/** This browser's sign-out is not confirmed: every cookie stays, so repeating it reaches UTS. */
export class SignOutUnfinishedError extends Error {
  constructor(
    readonly retryAfterSeconds: number | null,
    readonly resume?: () => Promise<void>
  ) {
    super('The sign-out did not finish; try again');
    this.name = 'SignOutUnfinishedError';
  }
}

class SignOutAccountChangedError extends SignOutUnfinishedError {
  constructor() {
    super(null);
    this.name = 'SignOutAccountChangedError';
  }
}

export type BrowserSignOutOptions = {
  callbackUrl: string;
  /** End every browser session of the original account. */
  revokeAllBrowsers?: boolean;
  /**
   * The account this sign-out is for, when the caller knows it. The legacy revocation refuses
   * with `session_changed` when the cookie now names another account, and an automatic retry is
   * offered only for a bound account: an unbound retry after a 503 could rotate a newer sign-in.
   */
  expectedUserId?: string;
};

/**
 * What a control needs beyond the sign-out itself: where its pending state starts, and where it
 * ends without a confirmation. `signOutBrowser` ignores both.
 */
export type BrowserSignOutAttemptOptions = BrowserSignOutOptions & {
  /** Called once an attempt is admitted, before its first request. */
  onStart?: () => void;
  /** Called when an admitted attempt stops without a confirmed sign-out. */
  onUnfinished?: () => void;
};

const REVOKE_PATH = '/api/auth/revoke-web-session';
const END_PATH = '/api/auth/uts/end';

/**
 * The cross-tab channel of NextAuth's own client (`next-auth/client/_utils.js` `BroadcastChannel`,
 * pinned 4.24.15): a `localStorage` write that the browser delivers to this origin's other tabs as
 * a `storage` event, never to the tab that wrote it. NextAuth's `signOut` posts this sign-out
 * message, so peers of either mode hear a sign-out from either mode. It carries no identity.
 */
const PEER_NOTICE_KEY = 'nextauth.message';
const PeerSignOutNoticeSchema = z.object({
  event: z.literal('session'),
  data: z.object({ trigger: z.literal('signout') }),
});

/** Whether a `storage` event is a sign-out another tab of this origin announced. */
export function isPeerSignOutNotice(key: string | null, newValue: string | null): boolean {
  if (key !== PEER_NOTICE_KEY || newValue === null) return false;
  try {
    return PeerSignOutNoticeSchema.safeParse(JSON.parse(newValue)).success;
  } catch {
    return false;
  }
}

function notifyPeerTabsOfSignOut(): void {
  try {
    // The millisecond time makes every sign-out a new value, so the browser raises the event.
    window.localStorage.setItem(
      PEER_NOTICE_KEY,
      JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: Date.now() })
    );
  } catch {
    // Storage the browser refuses leaves peers to their next check; this sign-out is still done.
  }
}

/** The whole seconds of a response's `Retry-After`, or null when it names none. */
export function retryAfterSeconds(response: Response): number | null {
  const value = response.headers.get('retry-after');
  return value !== null && /^\d{1,7}$/.test(value) ? Number(value) : null;
}

const revocationSchema = z.object({ revoked: z.boolean() });
const sessionChangedSchema = z.object({ error: z.literal('session_changed') });

async function isSignOutAccountChanged(response: Response): Promise<boolean> {
  if (response.status !== 409) return false;
  return sessionChangedSchema.safeParse(await response.json().catch(() => null)).success;
}

/**
 * The revocation answer's outcome: true revoked live sessions, false proved none were live for
 * this session's account. Null is a 2xx that does not name either, so it confirms nothing.
 */
export function revocationOutcome(body: unknown): boolean | null {
  const parsed = revocationSchema.safeParse(body);
  return parsed.success ? parsed.data.revoked : null;
}

/**
 * `callbackUrl` carrying the local-only outcome: the server answered `revoked: false`, so this
 * browser signs out without a confirmed global revocation. `signOut` navigates away, so the
 * parameter is what carries that distinction past the page. Existing parameters and the fragment
 * survive, for a relative or an absolute URL.
 */
export function withLocalSignOutNotice(callbackUrl: string): string {
  const hashIndex = callbackUrl.indexOf('#');
  const hash = hashIndex === -1 ? '' : callbackUrl.slice(hashIndex);
  const beforeHash = hashIndex === -1 ? callbackUrl : callbackUrl.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf('?');
  const target = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const params = new URLSearchParams(queryIndex === -1 ? '' : beforeHash.slice(queryIndex + 1));
  params.set(SIGN_OUT_SCOPE_PARAM, LOCAL_SIGN_OUT_SCOPE);
  const query = params.toString();
  return `${target}${query === '' ? '' : `?${query}`}${hash}`;
}

const endedEndSchema = z.strictObject({ status: z.literal('ended') });
const preparedEndSchema = z.strictObject({
  status: z.literal('prepared'),
  receipt: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
const nothingPendingSchema = z.strictObject({ status: z.literal('nothing_pending') });

function postEnd(
  body:
    | {
        action: 'prepare';
        revokeAllBrowsers: boolean;
        expectedUserId?: string;
        pendingEndOnly?: true;
      }
    | { action: 'commit'; receipt: string },
  signal?: AbortSignal
) {
  return fetch(END_PATH, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * `signal` belongs to the page that started the end: once it aborts, a later confirmation still
 * stands at the server, but this page no longer navigates; it throws the abort reason instead.
 */
async function finishBrowserEnd(
  receipt: string,
  callbackUrl: string,
  signal?: AbortSignal
): Promise<void> {
  const resume = () => finishBrowserEnd(receipt, callbackUrl, signal);
  const response = await postEnd({ action: 'commit', receipt }, signal).catch(() => null);
  signal?.throwIfAborted();
  if (response === null) throw new SignOutUnfinishedError(null, resume);
  if (!response.ok) {
    throw new SignOutUnfinishedError(
      retryAfterSeconds(response),
      response.status === 503 ? resume : undefined
    );
  }
  const body: unknown = await response.json().catch(() => null);
  signal?.throwIfAborted();
  if (response.status !== 200 || !endedEndSchema.safeParse(body).success) {
    throw new SignOutUnfinishedError(null, resume);
  }
  finishConfirmedSignOut(callbackUrl);
}

/**
 * Clear any loaded browser analytics identity before this page leaves. A confirmed sign-out must
 * not leave the previous account's persisted analytics identity to attribute later anonymous
 * activity, and an analytics failure must never block or delay the sign-out itself.
 */
function resetBrowserAnalyticsIdentity(): void {
  try {
    const client: typeof window.posthog | undefined =
      typeof window === 'undefined' ? undefined : window.posthog;
    if (client?.__loaded) client.reset();
  } catch {
    // Analytics is best-effort; the confirmed sign-out still leaves the page.
  }
}

/**
 * Tell this origin's other tabs, then leave for `callbackUrl`. Every confirmed sign-out ends here:
 * the server has settled the session, so no further request may discard whatever cookie a newer
 * sign-in holds.
 */
export function finishConfirmedSignOut(callbackUrl: string): void {
  resetBrowserAnalyticsIdentity();
  notifyPeerTabsOfSignOut();
  window.location.assign(callbackUrl);
}

/**
 * Signs this browser out, then loads `callbackUrl`.
 *
 * `nextauth`: revoke this session or every browser session before clearing the cookie. When the
 * revocation already cleared it or settled a bound local retry, never send a second sign-out.
 * An unconfirmed revocation keeps the cookie; a 503 or lost reply offers a retry only for a
 * bound account (`expectedUserId`).
 *
 * `uts`: a cookie-free prepare pins the original browser authority. Commit and retry present
 * only that receipt; they never choose another account from the browser's newer cookies.
 */
export async function signOutBrowser(
  mode: BrowserSessionMode,
  { callbackUrl, revokeAllBrowsers = false, expectedUserId }: BrowserSignOutOptions
): Promise<void> {
  if (mode === 'unresolved') throw new SignOutUnfinishedError(null);
  if (mode === 'nextauth') {
    // A revocation that never answered is unfinished: the server session may still be live, so
    // this browser keeps its cookies. A bound account may repeat the same request.
    const response = await fetch(REVOKE_PATH, {
      method: 'POST',
      ...(revokeAllBrowsers && expectedUserId === undefined
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(
              revokeAllBrowsers ? { expectedUserId } : { expectedUserId, localOnly: true }
            ),
          }),
    }).catch(() => {
      throw new SignOutUnfinishedError(
        null,
        expectedUserId === undefined
          ? undefined
          : () =>
              signOutBrowser('nextauth', {
                callbackUrl,
                revokeAllBrowsers,
                expectedUserId,
              })
      );
    });
    // A scoped browser authority refuses the legacy route: keep every cookie so the UTS end can
    // finish the sign-out this browser actually holds.
    if (response.status === 409) {
      if (await isSignOutAccountChanged(response)) throw new SignOutAccountChangedError();
      throw new SignOutUnfinishedError(null);
    }
    // Only an affirmative revocation completes a global sign-out. Any other answer leaves the
    // session live at the server, so the browser keeps its cookies and the control offers a retry
    // instead of navigating away as if every browser had signed out.
    if (!response.ok) {
      throw new SignOutUnfinishedError(
        retryAfterSeconds(response),
        // A 503 retry repeats only an account this attempt was bound to. Without one, another tab
        // may have signed in as someone else since, so a retry must be a fresh action rather than
        // an automatic POST of whatever cookies now exist.
        response.status === 503 && expectedUserId !== undefined
          ? () =>
              signOutBrowser('nextauth', {
                callbackUrl,
                revokeAllBrowsers,
                expectedUserId,
              })
          : undefined
      );
    }
    const body: unknown = await response.json().catch(() => null);
    // Both answers confirm the server side is settled: `true` revoked live sessions, `false`
    // proved this cookie names none (already ended elsewhere or expired). Either way this browser
    // signs out; a 2xx that names neither leaves every cookie and offers no retry. Only the
    // proven-local answer is marked, so a later page can tell it from a confirmed global sign-out.
    const outcome = revocationOutcome(body);
    if (outcome === null) throw new SignOutUnfinishedError(null);
    const boundLocal = !revokeAllBrowsers && expectedUserId !== undefined;
    // The route already confirmed this browser holds no live session for the bound account
    // (either it expired this request's cookies or proved no live session existed on a bound
    // local retry). A second NextAuth sign-out would be unbound and could clear a newer sign-in.
    if (response.headers.get('x-kilo-session-cleared') === '1' && (outcome || boundLocal)) {
      finishConfirmedSignOut(callbackUrl);
      return;
    }
    if (boundLocal) throw new SignOutUnfinishedError(null);
    // When a bound global revocation found no live session to revoke, preserve the account
    // binding through the local-only path so another tab's newer sign-in is never cleared.
    if (!outcome && expectedUserId !== undefined) {
      await signOutBrowser('nextauth', {
        callbackUrl: withLocalSignOutNotice(callbackUrl),
        revokeAllBrowsers: false,
        expectedUserId,
      });
      return;
    }
    resetBrowserAnalyticsIdentity();
    await signOut({
      callbackUrl:
        !outcome && revokeAllBrowsers ? withLocalSignOutNotice(callbackUrl) : callbackUrl,
    });
    return;
  }
  const response = await postEnd({
    action: 'prepare',
    revokeAllBrowsers,
    ...(expectedUserId === undefined ? {} : { expectedUserId }),
  }).catch(() => null);
  if (response === null) throw new SignOutUnfinishedError(null);
  if (!response.ok) {
    if (await isSignOutAccountChanged(response)) throw new SignOutAccountChangedError();
    throw new SignOutUnfinishedError(retryAfterSeconds(response));
  }
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 200 && endedEndSchema.safeParse(body).success) {
    finishConfirmedSignOut(callbackUrl);
    return;
  }
  const prepared = preparedEndSchema.safeParse(body);
  if (!prepared.success) throw new SignOutUnfinishedError(null);
  await finishBrowserEnd(prepared.data.receipt, callbackUrl);
}

/**
 * Finishes the sign-out this browser's authority still owes after an unconfirmed end, then loads
 * `callbackUrl`. The prepare is bound to that pending end, so a page left open while another tab
 * finished it and signed in again answers `nothing_pending` and ends nothing. It never widens the
 * end: the server continues a rotated sign-out everywhere as one, and a plain end stays plain.
 *
 * Resolves `ended` once the browser is on its way, `nothing_pending` when no end is owed, and
 * `refused` when the server will not finish it from here (a 4xx). Throws `SignOutUnfinishedError`
 * for an unconfirmed attempt (no reply or a 5xx); its `resume`, when present, repeats the same
 * receipt. Once `signal` aborts it never navigates and throws the abort reason.
 */
export async function finishPendingBrowserEnd(
  callbackUrl: string,
  signal?: AbortSignal
): Promise<'ended' | 'nothing_pending' | 'refused'> {
  const response = await postEnd(
    { action: 'prepare', revokeAllBrowsers: false, pendingEndOnly: true },
    signal
  ).catch(() => null);
  signal?.throwIfAborted();
  if (response === null) throw new SignOutUnfinishedError(null);
  if (response.status >= 500) {
    throw new SignOutUnfinishedError(response.status === 503 ? retryAfterSeconds(response) : null);
  }
  const body: unknown = await response.json().catch(() => null);
  signal?.throwIfAborted();
  if (response.status === 409 && nothingPendingSchema.safeParse(body).success) {
    return 'nothing_pending';
  }
  if (!response.ok) return 'refused';
  if (response.status === 200 && endedEndSchema.safeParse(body).success) {
    finishConfirmedSignOut(callbackUrl);
    return 'ended';
  }
  const prepared = preparedEndSchema.safeParse(body);
  if (!prepared.success) throw new SignOutUnfinishedError(null);
  await finishBrowserEnd(prepared.data.receipt, callbackUrl, signal);
  return 'ended';
}

/**
 * `signOutBrowser` in this deployment's mode. Resolves true once the browser is on its way to
 * `callbackUrl`, and false when the sign-out did not finish, after a toast that says the sign-out
 * is not confirmed and offers to try again. It claims neither state: a half-finished sign-out may
 * already have revoked the session this browser holds while the server has not confirmed its end.
 *
 * Each instance admits one UTS sign-out at a time. An attempt made while one is in flight resolves
 * false before its first request, without a toast: the sign-out is neither confirmed by it nor
 * started by it, so no caller may read that false as a second end, peer notice or navigation. A
 * finished sign-out keeps its admission until the page leaves.
 */
export function useBrowserSignOut(): (options: BrowserSignOutAttemptOptions) => Promise<boolean> {
  const mode = useBrowserSessionMode();
  // A UTS sign-out ends a server session and tells peers, so a second control in this instance
  // must not start another one. Recorded before the first await; React state would flush too late.
  const utsSignOutInFlight = useRef(false);
  return useCallback(
    async function attempt(
      options: BrowserSignOutAttemptOptions,
      resume?: () => Promise<void>
    ): Promise<boolean> {
      if (mode === 'uts') {
        if (utsSignOutInFlight.current) return false;
        utsSignOutInFlight.current = true;
      }
      try {
        options.onStart?.();
        if (resume === undefined) await signOutBrowser(mode, options);
        else await resume();
        return true;
      } catch (error) {
        // A real stop frees the shared control and the toast's retry to start once more.
        if (mode === 'uts') utsSignOutInFlight.current = false;
        options.onUnfinished?.();
        if (error instanceof SignOutAccountChangedError) {
          toast.error('Your sign-in changed. Refresh the page, then sign out.');
          return false;
        }
        if (!(error instanceof SignOutUnfinishedError)) throw error;
        const retry = error.resume;
        toast.error(
          "Sign-out isn't confirmed yet.",
          retry === undefined
            ? undefined
            : {
                action: { label: 'Try again', onClick: () => void attempt(options, retry) },
              }
        );
        return false;
      }
    },
    [mode]
  );
}
