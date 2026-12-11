import { createContext, useContext } from 'react';
import type { AccountCredential } from '@/src/shared/account-credential';

/*
 * The signed-in surface's credential. A released panel provides the UTS session (one access
 * token per scope); a local build that keeps the legacy device-code sign-in provides that
 * token. Request call sites read it here so the account identity used for cache keys
 * (`auth.token`) never has to be a bearer.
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
