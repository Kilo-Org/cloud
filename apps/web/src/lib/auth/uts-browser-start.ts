import { utsStartHref } from '@/lib/auth/uts-start-path';

/**
 * Starts the UTS browser sign-in as an ordinary top-level navigation from the user's click, so the
 * start route sees a same-origin, user-activated document request. `callbackPath` is a page path
 * the caller has already validated; the start route accepts nothing else. `sso`/`domain` are the
 * validated SSO routing hint (a bare `sso=true` is kept), never authority.
 */
export function startUtsBrowserSignIn(
  callbackPath: string,
  options: { sso?: boolean; domain?: string | null } = {}
): void {
  window.location.assign(
    utsStartHref({ callbackPath, sso: options.sso, domain: options.domain })
  );
}
