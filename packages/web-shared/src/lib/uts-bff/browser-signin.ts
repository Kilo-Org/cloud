import 'server-only';

import { utsBrowserSessionEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

/**
 * The browser sign-in surface. Registered serving deployments (production and local development)
 * serve UTS browser sign-in; unregistered deployments fall back to NextAuth. Whether a browser
 * already holds a UTS session is the auth read's answer in `user/server.ts`; the sign-in pages
 * ask that one question instead of a second, sign-in-only probe here.
 */

/** Whether this deployment serves browser sign-in on UTS at all. */
export function servesUtsBrowserSignIn(): boolean {
  return utsBrowserSessionEnvironment() !== null;
}
