import { createContext, useContext } from 'react';
import type { AccountCredential } from '@/src/shared/account-credential';

/*
 * The signed-in surface's credential. The panel provides a UTS-only credential exposing
 * `apiBaseUrl`, a stable `identity` for cache keys, and `tokenFor(scope, path)` for the access
 * token one receiver checks. Request call sites read it here so the account identity used for
 * cache keys never has to be a bearer.
 */
const AccountCredentialContext = createContext<AccountCredential | null>(null);

export const AccountCredentialProvider = AccountCredentialContext.Provider;

export const useAccountCredential = (): AccountCredential => {
  const credential = useContext(AccountCredentialContext);
  if (credential === null) {
    throw new Error('useAccountCredential must be used within a signed-in panel');
  }
  return credential;
};
