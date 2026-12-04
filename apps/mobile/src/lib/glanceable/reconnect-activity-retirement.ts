import { Platform } from 'react-native';

import { MobileUtsError } from '@/lib/auth/uts-error';
import { readOrganizationForReconnect } from './scope';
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
  assertActivityRetirementCurrent(attempt);
  if (tokens.length > 0) {
    await attempt.deleteTokens(tokens, dispatched);
  }
  assertActivityRetirementCurrent(attempt);
}

export function rememberActivityRecovery(
  attempt: ReconnectActivityRetirement,
  registerCurrentActivity: (organizationId: string | null, userId: string) => void
): Set<string> {
  const dispatched = new Set<string>();
  attempt.restoreUsing(async assertOwner => {
    async function readCurrentScope() {
      const selection = await readOrganizationForReconnect();
      assertOwner();
      return {
        ctx:
          selection.status === 'unreadable'
            ? undefined
            : { userId: attempt.userId, organizationId: selection.value },
        isCurrent: () => {
          assertOwner();
          return selection.isCurrent();
        },
      };
    }
    assertOwner();
    const initial = await readCurrentScope();
    const scopeIsCurrent = initial.isCurrent();
    if (Platform.OS === 'android' && dispatched.size > 0) {
      forgetRetiredAndroidActivityTokens(dispatched);
    }
    if (scopeIsCurrent && initial.ctx === undefined) {
      return;
    }
    if (Platform.OS === 'ios') {
      // Only the iOS recovery path loads the native Live Activity reconciler.
      const { restoreFollowedSessionCards } =
        await import('@/glanceable-ios/session-follow-restore');
      assertOwner();
      await restoreFollowedSessionCards(async () => {
        const scope = await readCurrentScope();
        return scope.ctx === undefined
          ? { kind: 'unreadable' }
          : { kind: 'account', ctx: scope.ctx, isCurrent: scope.isCurrent };
      });
    } else {
      // Only the Android recovery path loads the native followed-card store.
      const { restoreFollowedSessionCardsFromStorage } =
        await import('@/glanceable-android/session-follow-storage');
      assertOwner();
      await restoreFollowedSessionCardsFromStorage(readCurrentScope);
    }
    let scope = await readCurrentScope();
    while (!scope.isCurrent()) {
      // eslint-disable-next-line no-await-in-loop -- an organization choice superseded this read
      scope = await readCurrentScope();
    }
    if (scope.ctx !== undefined) {
      registerCurrentActivity(scope.ctx.organizationId, scope.ctx.userId);
    }
  });
  return dispatched;
}
