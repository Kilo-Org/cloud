import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { chainSave, coalesceSave, type CoalesceSaveResult } from '@/lib/hooks/save-chain';

/**
 * A queued save that did not run because the account that asked for it left. The
 * person who would read the failure is gone too, so a caller shows no message.
 */
export class AccountChangedError extends Error {
  constructor() {
    super('The account changed before the queued save ran');
    this.name = 'AccountChangedError';
  }
}

/**
 * {@link chainSave} for a write sent under the signed-in account. The queue
 * outlives a sign-out and an account switch, so a write that is still waiting
 * then must not run: it would land on the next account with that account's
 * credentials.
 */
function runForAccount<T>(epoch: number, run: () => Promise<T>): Promise<T> {
  if (!isCurrentAuthEpoch(epoch) || isSignOutActive()) {
    return Promise.reject(new AccountChangedError());
  }
  return run();
}

export async function chainAccountSave<T>(key: string, run: () => Promise<T>): Promise<T> {
  const epoch = currentAuthEpoch();
  const saved = await chainSave(key, () => runForAccount(epoch, run));
  return saved;
}

/**
 * {@link coalesceSave} for a write sent under the signed-in account. Each
 * coalesced operation checks the account fence immediately before it runs, so
 * a write queued across an account switch or sign-out is rejected with
 * {@link AccountChangedError} instead of landing on the next account.
 */
export function coalesceAccountSave<T>(
  key: string,
  run: () => Promise<T>
): Promise<CoalesceSaveResult<T>> {
  const epoch = currentAuthEpoch();
  return coalesceSave(key, () => runForAccount(epoch, run));
}
