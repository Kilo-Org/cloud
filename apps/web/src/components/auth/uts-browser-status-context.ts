'use client';

import { createContext, useContext } from 'react';

export type UtsBrowserStatus = {
  status: 'authenticated' | 'unauthenticated' | 'loading';
  family: 'uts' | 'nextauth' | null;
  isNewUser: boolean;
  viewerAttempt: string | null;
  /** Whether the first browser session check has answered. */
  checkSettled: boolean;
  /** Whether the SSR-seeded `['user']` fallback has been retired for this page. */
  seedRetired: boolean;
};

export const UtsBrowserStatusContext = createContext<UtsBrowserStatus | null>(null);

export function useUtsBrowserStatus() {
  return useContext(UtsBrowserStatusContext);
}
