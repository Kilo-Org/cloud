import { Platform } from 'react-native';

import { MobileUtsError } from '@/lib/auth/uts-error';
import { getSelectedOrganizationId } from './scope';
import { forgetRetiredAndroidActivityTokens } from './session-activity-tokens-android';
import { type ReconnectActivityRetirement } from './sink-registry';

export function assertActivityRetirementCurrent(attempt: ReconnectActivityRetirement): void {
  if (attempt.signal.aborted) {
    throw new MobileUtsError('superseded');
  }
  attempt.assertCurrent();
}

export async function retireReconnectActivityTokens(
  tokens: readonly string[],
  attempt: ReconnectActivityRetirement,
  dispatched: Set<string>
): Promise<void> {
  for (const token of tokens) {
    assertActivityRetirementCurrent(attempt);
    dispatched.add(token);
    // eslint-disable-next-line no-await-in-loop -- drain each sent delete before recovering any row
    await attempt.deleteToken(token);
  }
  assertActivityRetirementCurrent(attempt);
}

export function rememberActivityRecovery(
  attempt: ReconnectActivityRetirement,
  publishedOrganization: string | null | undefined,
  registerCurrentActivity: (organizationId: string | null, userId: string) => void
): Set<string> {
  const dispatched = new Set<string>();
  attempt.restoreUsing(async assertOwner => {
    const organizationId =
      publishedOrganization === undefined
        ? await getSelectedOrganizationId()
        : publishedOrganization;
    assertOwner();
    registerCurrentActivity(organizationId, attempt.userId);
    if (Platform.OS === 'ios') {
      // Only the iOS recovery path loads the native Live Activity reconciler.
      const { restoreFollowedSessionCards } =
        await import('@/glanceable-ios/session-follow-restore');
      await restoreFollowedSessionCards(async () => {
        await Promise.resolve();
        assertOwner();
        return { kind: 'account', ctx: { userId: attempt.userId, organizationId } };
      });
    } else {
      forgetRetiredAndroidActivityTokens(dispatched);
      // Only the Android recovery path loads the native followed-card store.
      const { restoreFollowedSessionCardsFromStorage } =
        await import('@/glanceable-android/session-follow-storage');
      assertOwner();
      await restoreFollowedSessionCardsFromStorage();
    }
  });
  return dispatched;
}
