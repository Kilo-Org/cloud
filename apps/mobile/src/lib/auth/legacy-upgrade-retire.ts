import * as SecureStore from '@/lib/auth/secure-store';
import { buildAuthHeaders } from '@/lib/auth/auth-header';
import {
  chainLogoutCleanupRecords,
  hasLogoutCleanupObligation,
  type LogoutCleanupRecord,
  logoutCleanupRecordFor,
  uniqueTokens,
  upsertLogoutCleanupRecord,
} from '@/lib/auth/logout-cleanup';
import { fenceLegacyUpgradeCleanup } from '@/lib/auth/logout-reconciliation';
import { WEB_BASE_URL } from '@/lib/config';
import { emitNotificationTokenUpdated, getDevicePushTokenOutcome } from '@/lib/notifications';
import { AUTH_TOKEN_KEY } from '@/lib/storage-keys';

/**
 * Best-effort retirement of the device push row with the legacy credential an
 * upgraded install still holds, before that credential is deleted. The call
 * mirrors the single (unbatched) tRPC wire format the legacy link used. Any
 * failure — an expired session, a refused legacy bearer, no network — leaves
 * the tombstone below to retire the row at the next authenticated chance.
 */
async function unregisterPushTokenWithLegacyCredential(
  legacyToken: string,
  pushToken: string
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, 10_000);
  try {
    const response = await fetch(`${WEB_BASE_URL}/api/trpc/user.unregisterPushToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...buildAuthHeaders(legacyToken) },
      body: JSON.stringify({ token: pushToken }),
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Retire the push registration of a legacy-only install that upgraded to the
 * UTS-only build and starts signed out. While the legacy credential is still
 * stored, one best-effort unregister runs with it; whatever it cannot finish
 * is merged into that account's logout-cleanup record (never replacing work
 * an earlier logout still owes), so the next sign-in of that account retires
 * the row through the ordinary reconciliation. The legacy credential is
 * deleted either way. Returns true when a legacy credential was present, so
 * the caller runs this exactly once per upgrade.
 */
export async function tombstoneLegacyUpgradePushRegistration(
  userId: string | null
): Promise<boolean> {
  let present = false;
  await fenceLegacyUpgradeCleanup(async () => {
    present = await runLegacyUpgradePushRetirement(userId);
  });
  return present;
}

async function runLegacyUpgradePushRetirement(userId: string | null): Promise<boolean> {
  let legacyToken: string | null = null;
  try {
    legacyToken = await SecureStore.getItemAsync(AUTH_TOKEN_KEY);
  } catch {
    return false;
  }
  if (legacyToken === null || legacyToken === '') {
    return false;
  }

  let pushToken: string | null = null;
  let pushLookupFailed = false;
  try {
    const outcome = await getDevicePushTokenOutcome();
    if (outcome.kind === 'token') {
      pushToken = outcome.token;
    } else if (outcome.kind === 'lookup-failed') {
      pushLookupFailed = true;
    }
  } catch {
    pushLookupFailed = true;
  }
  const retired =
    pushToken !== null && (await unregisterPushTokenWithLegacyCredential(legacyToken, pushToken));
  if (retired) {
    emitNotificationTokenUpdated('unregistered');
  }
  const needsPushUnregister = pushLookupFailed || (pushToken !== null && !retired);

  if (needsPushUnregister) {
    await chainLogoutCleanupRecords(records => {
      const pending = logoutCleanupRecordFor(records, userId);
      const record: LogoutCleanupRecord = {
        userId,
        pushTokens: uniqueTokens([
          ...(pending?.pushTokens ?? []),
          ...(pushToken !== null ? [pushToken] : []),
        ]),
        pushLookupPending: pushLookupFailed || (pending?.pushLookupPending ?? false),
        needsActivityUnregister: pending?.needsActivityUnregister ?? false,
        activityTokens: pending?.activityTokens ?? [],
        activityRegistrations: pending?.activityRegistrations ?? [],
        failedAt: Date.now(),
      };
      return hasLogoutCleanupObligation(record)
        ? upsertLogoutCleanupRecord(records, record)
        : records;
    });
  }
  await SecureStore.deleteItemAsync(AUTH_TOKEN_KEY).catch(() => undefined);
  return true;
}
