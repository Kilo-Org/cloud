import { currentAuthEpoch, isCurrentAuthEpoch } from './auth-epoch';
import { readRecord } from './uts-grant-store';
import { hasPublishedGrant, publishMobileGrant, restoreMobileGrant } from './uts-session';

/**
 * Loads the stored grant into a process with no grant in memory (a cold
 * background task), so its delivery cleanup can authorize. Only a grant bound
 * to an account qualifies, and the server must confirm it for that account.
 * Answers that account and the auth epoch it serves, or null when there is
 * none or it cannot be confirmed now.
 */
export async function loadStoredGrantOwner(): Promise<{ userId: string; epoch: number } | null> {
  const epoch = currentAuthEpoch();
  const record = await readRecord();
  if (hasPublishedGrant() || record?.kind !== 'grant' || record.boundUserId === undefined) {
    return null;
  }
  const loadable = () => !hasPublishedGrant() && isCurrentAuthEpoch(epoch);
  const restored = await restoreMobileGrant(epoch, loadable);
  if (restored.kind !== 'grant' || !loadable()) {
    return null;
  }
  publishMobileGrant(restored.session, epoch);
  return { userId: restored.session.subject.userId, epoch };
}
