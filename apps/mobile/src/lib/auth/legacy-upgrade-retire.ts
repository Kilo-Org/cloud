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
import { emitNotificationTokenUpdated, getDevicePushTokenForCleanup } from '@/lib/notifications';
import { AUTH_TOKEN_KEY } from '@/lib/storage-keys';
import * as z from 'zod';

const legacyTokenPayloadSchema = z.object({ kiloUserId: z.string().optional() });

const legacyGetMeResponseSchema = z.object({
  result: z.object({ data: z.object({ id: z.string() }) }),
});

const LEGACY_IDENTITY_TIMEOUT_MS = 5_000;

/**
 * Best-effort durable id of the account a legacy credential belongs to. The
 * token is a Kilo API JWT whose payload carries `kiloUserId`; decode-only,
 * because the server already accepted the credential at sign-in and the app
 * holds no signing secret. A non-JWT or malformed token falls back to asking
 * the API with that credential, so the tombstone records a known owner
 * whenever the credential can name one instead of an unknown owner that no
 * later account can retry under its own auth.
 */
async function resolveLegacyOwner(legacyToken: string): Promise<string | null> {
  const decoded = readLegacyJwtUserId(legacyToken);
  return decoded ?? (await readLegacyUserIdFromApi(legacyToken));
}

function readLegacyJwtUserId(token: string): string | null {
  try {
    const segments = token.split('.');
    if (segments.length !== 3) {
      return null;
    }
    const payloadSegment = segments[1];
    if (payloadSegment === undefined) {
      return null;
    }
    const base64 = payloadSegment.replaceAll('-', '+').replaceAll('_', '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const parsed = legacyTokenPayloadSchema.safeParse(JSON.parse(atob(padded)));
    return parsed.success ? (parsed.data.kiloUserId ?? null) : null;
  } catch {
    return null;
  }
}

async function readLegacyUserIdFromApi(legacyToken: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, LEGACY_IDENTITY_TIMEOUT_MS);
  try {
    const response = await fetch(`${WEB_BASE_URL}/api/trpc/user.getMe`, {
      method: 'GET',
      headers: buildAuthHeaders(legacyToken),
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const parsed = legacyGetMeResponseSchema.safeParse(await response.json());
    return parsed.success ? parsed.data.result.data.id : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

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
    const ok = response.ok;
    await response.body?.cancel().catch(() => undefined);
    return ok;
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
  // With no cached identity, the credential itself names the former account:
  // resolve it BEFORE the unregister and the delete, so the tombstone is
  // owner-known and that account's next sign-in can retry it under its own
  // auth instead of leaving an unknown-owner record for 30 days.
  const owner = userId ?? (await resolveLegacyOwner(legacyToken));

  let pushToken: string | null = null;
  let pushLookupFailed = false;
  try {
    const outcome = await getDevicePushTokenForCleanup();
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
      const pending = logoutCleanupRecordFor(records, owner);
      const record: LogoutCleanupRecord = {
        userId: owner,
        pushTokens: uniqueTokens([
          ...(pending?.pushTokens ?? []),
          ...(pushToken !== null ? [pushToken] : []),
        ]),
        pushLookupPending: pushLookupFailed || (pending?.pushLookupPending ?? false),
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
