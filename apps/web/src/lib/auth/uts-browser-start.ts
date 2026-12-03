/**
 * Starts the UTS browser sign-in as an ordinary top-level navigation from the user's click, so the
 * start route sees a same-origin, user-activated document request. `callbackPath` is a page path
 * the caller has already validated; the start route accepts nothing else.
 */
export function startUtsBrowserSignIn(callbackPath: string): void {
  window.location.assign(`/api/auth/uts/start?${new URLSearchParams({ callbackPath })}`);
}
