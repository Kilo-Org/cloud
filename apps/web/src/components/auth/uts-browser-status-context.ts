'use client';

import { createContext, useContext } from 'react';
import type { ClientUser } from '@/lib/user/client-user';

export type UtsBrowserStatus = {
  status: 'authenticated' | 'unauthenticated' | 'loading';
  family: 'uts' | 'nextauth' | null;
  isNewUser: boolean;
  viewerAttempt: string | null;
  /** Whether the first browser session check has answered. */
  checkSettled: boolean;
  /** Whether the SSR-seeded `['user']` fallback has been retired for this page. */
  seedRetired: boolean;
  /**
   * Whether the last resolved viewer identity may stay visible across a non-sign-out
   * transition. False once a non-`signed_in` check has answered, even while `status` stays
   * `authenticated`.
   */
  viewerRetained?: boolean;
  /** Bumped when the provider discards cached identity, such as on a peer sign-out. */
  identityReset?: number;
  /**
   * Identifies the signed-in session whose viewer identity may be retained. A fresh sign-in
   * answer for another session changes it, so the previous identity is not surfaced across it.
   */
  viewerSession?: string | null;
  /** The viewer identity the provider is currently showing, resolved or retained. */
  viewerUser?: ClientUser;
  /** Whether this tab's session ended and the page tree must be replaced by a sign-in screen. */
  sessionEnded?: boolean;
};

export const UtsBrowserStatusContext = createContext<UtsBrowserStatus | null>(null);

export function useUtsBrowserStatus() {
  return useContext(UtsBrowserStatusContext);
}
