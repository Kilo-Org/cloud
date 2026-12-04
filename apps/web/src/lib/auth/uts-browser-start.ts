/**
 * Starts the UTS browser sign-in as an ordinary top-level navigation from the user's click, so the
 * start route sees a same-origin, user-activated document request. `callbackPath` is a page path
 * the caller has already validated; the start route accepts nothing else. `internal` marks the
 * stage-0 opt-in entry; `sso`/`domain` are the validated SSO routing hint (a bare `sso=true` is
 * kept), never authority.
 */
export function startUtsBrowserSignIn(
  callbackPath: string,
  options: { internal?: boolean; sso?: boolean; domain?: string | null } = {}
): void {
  const params = new URLSearchParams({ callbackPath });
  if (options.internal) params.set('entry', 'internal');
  if (options.sso || options.domain) params.set('sso', 'true');
  if (options.domain) params.set('domain', options.domain);
  window.location.assign(`/api/auth/uts/start?${params}`);
}
