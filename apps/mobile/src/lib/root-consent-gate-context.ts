import { createContext, useContext } from 'react';

/**
 * Whether the active account's root consent gate currently reports accepted.
 * Defaulting to `false` keeps isolated consumers without a provider holding,
 * matching the loading/pending/error state.
 */
export const RootConsentGateAcceptedContext = createContext(false);

/** Whether the root consent gate currently reports the active account accepted. */
export function useRootConsentAccepted(): boolean {
  return useContext(RootConsentGateAcceptedContext);
}
