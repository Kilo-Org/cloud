import * as SecureStore from '@/lib/auth/secure-store';
import { readStoredValueForUpdate } from '@/lib/auth/secure-store-value';
import {
  forgetUnreadableStoreReports,
  reportUnreadableStore,
} from '@/lib/auth/unreadable-store-report';
import * as Sentry from '@sentry/react-native';
import * as z from 'zod';

import { emitNotificationTokenUpdated, getDevicePushTokenOutcome } from '@/lib/notifications';
import { type ActivityTokenLifetime, getGlanceableDelivery } from '@/lib/glanceable/sink-registry';
import { chainSave } from '@/lib/hooks/save-chain';
import {
  type ObservedRegistrationVersion,
  observedRegistrationVersions,
} from '@/lib/glanceable/unregister-session';
import { readCachedUserId } from '@/lib/persist/read-cache';
import { queryClient } from '@/lib/query-client';
import { AUTH_TOKEN_KEY, LOGOUT_CLEANUP_TOMBSTONE_KEY } from '@/lib/storage-keys';
import { isKeychainInteractionRefused } from '@/lib/telemetry/secure-store-events';
import { retireDeviceRemoteState } from '@/lib/auth/device-retire';
import { buildAuthHeaders } from '@/lib/auth/auth-header';
import { WEB_BASE_URL } from '@/lib/config';

/**
 * Safe-retry records for remote cleanup that failed at logout (DEC-01).
 *
 * One record is stored per account, keyed by `userId` (`null` while the
 * account identity is unknown). Every mutator reads the record list it is
 * about to change inside `chainSave`, so a logout, an account/org switch and
 * the reconciliation retry never race each other. A record is merged with the
 * obligations already pending for the same account, and a record written for
 * one account is never removed or rewritten while another account is handled.
 *
 * A failed device-session revoke is NOT retried. The device already destroyed
 * the refresh token locally, and the access token expires within 1 h, so the
 * orphaned row is dead — it only lingers in the session list until then. A
 * push token is different: an unregistered device keeps receiving
 * notifications for the signed-out account until the row is gone, which the
 * user sees.
 *
 * The record is written directly with `SecureStore.setItemAsync`, deliberately
 * NOT epoch-fenced: it must survive sign-out by design, and sign-out must
 * never delete it.
 */

/**
 * Every field is validated so a malformed record is discarded instead of being
 * interpreted as a different-account skip or driving unsafe remote cleanup.
 * `z.number()` rejects NaN and Infinity, so `failedAt` is always finite.
 *
 * `pushLookupPending` records a logout whose device push token could not be
 * read: reconciliation re-reads the stable device token then. `pushTokens`
 * holds every token value still waiting for an unregister, so a rotated token
 * is not dropped when a newer logout succeeds.
 */
const logoutCleanupRecordSchema = z.object({
  /** Account identity at logout, or null when it was unknown. */
  userId: z.string().nullable(),
  pushTokens: z.array(z.string()),
  pushLookupPending: z.boolean(),
  /** Activity-token unregister (Live Activity / push-to-start) outstanding. */
  needsActivityUnregister: z.boolean(),
  /** The exact activity tokens captured at logout; retried verbatim. */
  activityTokens: z.array(z.string()),
  /**
   * The registration versions those tokens last answered for. A UTS delivery grant retires the
   * version it observed, so a retry after a restart must name it, not the token form.
   */
  activityRegistrations: z
    .array(
      z.object({
        token: z.string(),
        sessionId: z.string().nullable(),
        id: z.string(),
        updatedAt: z.string(),
      })
    )
    .default([]),
  /** Epoch ms of the latest failed logout; records past 30 days are discarded. */
  failedAt: z.number(),
});

export type LogoutCleanupRecord = z.infer<typeof logoutCleanupRecordSchema>;

/** Account identity a record belongs to; null while it is unknown. */
type LogoutCleanupOwner = string | null;

/**
 * The pre-ownership record shape (a single object, one `pushToken`). It is
 * read as a one-record list so an obligation written by the previous version
 * survives the update; the next write persists the versioned list.
 */
const legacyLogoutCleanupRecordSchema = z.object({
  userId: z.string().nullable(),
  pushToken: z.string().nullable(),
  needsPushUnregister: z.boolean(),
  needsActivityUnregister: z.boolean().default(false),
  activityTokens: z.array(z.string()).default([]),
  activityRegistrations: z
    .array(
      z.object({
        token: z.string(),
        sessionId: z.string().nullable(),
        id: z.string(),
        updatedAt: z.string(),
      })
    )
    .default([]),
  failedAt: z.number(),
});

const LOGOUT_CLEANUP_STORE_VERSION = 2;

/** The versioned store envelope; its entries are validated one by one. */
const logoutCleanupStoreEnvelopeSchema = z.object({
  version: z.number(),
  records: z.array(z.unknown()),
});

/**
 * A read that feeds a read-modify-write keeps "nothing stored" and "could not
 * read" apart, so a mutation aborts instead of persisting a list derived from
 * a store it never read.
 *
 * `unreadable` is the read itself failing: a failed keychain read or a locked
 * device. It says nothing about what the store holds, and a later read can
 * still return the records.
 *
 * `unsupported` is a valid payload this build cannot interpret: an unknown
 * store version, or neither known shape. Its records stay unreadable for this
 * build, so it is kept for the build that wrote it.
 *
 * `corrupt` is a payload that is not valid JSON, so nothing in it is
 * recoverable and the next write may replace it.
 */
export type LogoutCleanupStoreRead =
  | { readonly status: 'records'; readonly records: LogoutCleanupRecord[] }
  | { readonly status: 'unreadable' }
  | { readonly status: 'unsupported' }
  | { readonly status: 'corrupt' };

type ParsedJson = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

/** What parsing a stored string can report; a failed read never reaches here. */
type ParsedStoreRead = Exclude<LogoutCleanupStoreRead, { status: 'unreadable' }>;

function parseJson(raw: string): ParsedJson {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function parseStoredRecords(raw: string | null): ParsedStoreRead {
  if (raw === null) {
    return { status: 'records', records: [] };
  }
  const parsed = parseJson(raw);
  if (!parsed.ok) {
    return { status: 'corrupt' };
  }
  const envelope = logoutCleanupStoreEnvelopeSchema.safeParse(parsed.value);
  if (envelope.success) {
    // An unknown store version may carry entries this build cannot interpret;
    // rewriting it would drop them.
    if (envelope.data.version !== LOGOUT_CLEANUP_STORE_VERSION) {
      return { status: 'unsupported' };
    }
    // Validate per entry: one malformed record must not discard the rest.
    const records: LogoutCleanupRecord[] = [];
    for (const entry of envelope.data.records) {
      const record = logoutCleanupRecordSchema.safeParse(entry);
      if (record.success) {
        records.push(record.data);
      }
    }
    return { status: 'records', records: dedupeByOwner(records) };
  }
  const legacy = legacyLogoutCleanupRecordSchema.safeParse(parsed.value);
  return legacy.success
    ? { status: 'records', records: [fromLegacyRecord(legacy.data)] }
    : { status: 'unsupported' };
}

function fromLegacyRecord(
  legacy: z.infer<typeof legacyLogoutCleanupRecordSchema>
): LogoutCleanupRecord {
  return {
    userId: legacy.userId,
    pushTokens: legacy.needsPushUnregister && legacy.pushToken !== null ? [legacy.pushToken] : [],
    pushLookupPending: legacy.needsPushUnregister && legacy.pushToken === null,
    needsActivityUnregister: legacy.needsActivityUnregister,
    activityTokens: legacy.activityTokens,
    activityRegistrations: legacy.activityRegistrations,
    failedAt: legacy.failedAt,
  };
}

/** One record per owner; the first valid entry for an owner wins. */
function dedupeByOwner(records: readonly LogoutCleanupRecord[]): LogoutCleanupRecord[] {
  const byOwner = new Map<string, LogoutCleanupRecord>();
  for (const record of records) {
    const key = record.userId ?? '';
    if (!byOwner.has(key)) {
      byOwner.set(key, record);
    }
  }
  return [...byOwner.values()];
}

/**
 * Reads the stored records for a read-modify-write. A failed keychain read or a
 * locked device is `unreadable`, and an unknown store version or an
 * unrecognized payload is `unsupported`: a caller must leave the key alone
 * rather than persist a list derived from a store it never read or cannot
 * decode. A malformed entry inside the current version is discarded on its own
 * so the valid records survive.
 *
 * An unsupported or corrupt payload is reported once per process and state, so
 * one unchanged store state is one event rather than one per read. A failed
 * read is reported by the secure-store read path instead.
 */
export async function readLogoutCleanupStore(): Promise<LogoutCleanupStoreRead> {
  const stored = await readStoredValueForUpdate(LOGOUT_CLEANUP_TOMBSTONE_KEY);
  if (stored.status === 'unreadable') {
    return { status: 'unreadable' };
  }
  const read = parseStoredRecords(stored.value);
  if (read.status !== 'records') {
    reportUnreadableStore(read.status);
  }
  return read;
}

/** Read-only view of the pending records; an unreadable or unsupported store reads as none. */
export async function readLogoutCleanupRecords(): Promise<LogoutCleanupRecord[]> {
  const read = await readLogoutCleanupStore();
  return read.status === 'records' ? read.records : [];
}

/** Whether the record still describes remote work to retry. */
export function hasLogoutCleanupObligation(record: LogoutCleanupRecord): boolean {
  return record.pushLookupPending || record.pushTokens.length > 0 || record.needsActivityUnregister;
}

/** Removes only the record of `owner`; every other record is kept. */
function removeLogoutCleanupRecord(
  records: readonly LogoutCleanupRecord[],
  owner: LogoutCleanupOwner
): LogoutCleanupRecord[] {
  return records.filter(record => record.userId !== owner);
}

/**
 * Persists the record list, dropping records with nothing left to retry.
 *
 * Mutating callers must run read → change → write inside
 * `chainSave(LOGOUT_CLEANUP_TOMBSTONE_KEY)`; `chainLogoutCleanupRecords` does
 * that for standalone callers.
 */
export async function writeLogoutCleanupRecords(
  records: readonly LogoutCleanupRecord[]
): Promise<void> {
  const live = dedupeByOwner(records.filter(record => hasLogoutCleanupObligation(record)));
  await (live.length === 0
    ? SecureStore.deleteItemAsync(LOGOUT_CLEANUP_TOMBSTONE_KEY)
    : SecureStore.setItemAsync(
        LOGOUT_CLEANUP_TOMBSTONE_KEY,
        JSON.stringify({ version: LOGOUT_CLEANUP_STORE_VERSION, records: live })
      ));
  // This write repaired or replaced whatever this process could not read, so a
  // later unreadable state is new information and earns its own report. A
  // failed write throws before here and keeps the claim.
  forgetUnreadableStoreReports();
}

/**
 * Reads, changes and writes the record list as one serialized transaction with
 * the other logout-cleanup writers.
 */
async function chainLogoutCleanupRecords(
  mutate: (records: LogoutCleanupRecord[]) => LogoutCleanupRecord[]
): Promise<void> {
  await chainSave(LOGOUT_CLEANUP_TOMBSTONE_KEY, async () => {
    const read = await readLogoutCleanupStore();
    if (read.status === 'unreadable' || read.status === 'unsupported') {
      // Nothing safe to modify: keep the payload for the build that wrote it.
      return;
    }
    // A corrupt payload has nothing recoverable, so this write repairs it.
    await writeLogoutCleanupRecords(mutate(read.status === 'records' ? read.records : []));
  });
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
  let legacyToken: string | null;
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

/**
 * Runs remote logout cleanup while the token owner still serves auth headers
 * (called by sign-out BEFORE the epoch bump and BEFORE any credential
 * deletion). It NEVER throws: every step is internally caught, so a remote
 * or storage failure can never block local sign-out.
 *
 * - The device push token is unregistered FIRST, then the current device
 *   session is revoked. The order is required, not cosmetic: the revoke ends
 *   this credential's auth, so a deletion that lands after it is refused with
 *   "Device session is no longer active", and an account that cannot sign back
 *   in never retries it. Both calls are serial but share ONE
 *   `CONTROL_PLANE_DEADLINE_MS` budget, so local sign-out waits at most 15 s
 *   for the pair; the alternative — running them concurrently — loses the
 *   deletion to the race. The push step is capped at half that budget, so a
 *   stalled unregister is retried from its record while the revoke still gets
 *   its own attempt on the budget that is left.
 * - A failed revoke is not recorded: see the record type for why. A failed
 *   push or activity-token unregister is merged into this account's record; a
 *   fully successful one leaves this account's record only when no earlier
 *   obligation for it is still pending, and never touches another account's
 *   record.
 */
export async function runLogoutCleanup(): Promise<void> {
  try {
    const userId = readCachedUserId(queryClient);
    // Terminal blanking can already be retiring tokens. Finish its record
    // write before full logout merges into that same account's record.
    await awaitActivityCleanupSettled();

    // Push token outcome: 'none' → nothing to unregister; 'lookup-failed' →
    // a server row may exist, so reconciliation re-reads the stable device
    // token and the record marks the lookup as pending.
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
      // Defensive: the outcome function never throws by contract.
      pushLookupFailed = true;
    }

    // Unregister activity tokens (Live Activity / push-to-start) before the
    // device session revoke: the revoke ends this token's auth, so a later
    // delete can only answer 401. A failed unregister is recorded and retried
    // at the next authenticated opportunity against the recorded tokens only.
    const activityResult = await getGlanceableDelivery().unregisterTokens();
    const needsActivityUnregister = !activityResult.ok;

    // The device push token goes before the revoke, and the pair shares ONE
    // control-plane budget; see `retireDeviceRemoteState`.
    const unregister = await retireDeviceRemoteState(pushToken);

    // A fulfilled unregister for a real token is a definitive outcome; emit
    // it. No emit when there is no token (nothing was unregistered).
    if (pushToken !== null && unregister.status === 'fulfilled') {
      emitNotificationTokenUpdated('unregistered');
    }

    const needsPushUnregister =
      pushLookupFailed || (pushToken !== null && unregister.status === 'rejected');

    try {
      await chainLogoutCleanupRecords(records => {
        const pending = logoutCleanupRecordFor(records, userId);
        const pushTokenHandled = pushToken !== null && unregister.status === 'fulfilled';
        const record: LogoutCleanupRecord = {
          userId,
          // Keep token values still owed by an earlier logout of this
          // account, minus the one this logout just unregistered.
          pushTokens: uniqueTokens([
            ...(pending?.pushTokens ?? []).filter(
              token => !(pushTokenHandled && token === pushToken)
            ),
            ...(needsPushUnregister && pushToken !== null ? [pushToken] : []),
          ]),
          // This logout read the device token (or its absence) again, so its
          // outcome supersedes an earlier unknown-token attempt.
          pushLookupPending: pushLookupFailed,
          needsActivityUnregister:
            needsActivityUnregister || (pending?.needsActivityUnregister ?? false),
          activityTokens: uniqueTokens([
            ...(pending?.needsActivityUnregister ? pending.activityTokens : []),
            ...(needsActivityUnregister ? activityResult.tokens : []),
          ]),
          activityRegistrations: uniqueRegistrations([
            ...(pending?.needsActivityUnregister ? pending.activityRegistrations : []),
            ...(needsActivityUnregister ? observedRegistrationVersions(activityResult.tokens) : []),
          ]),
          failedAt: Date.now(),
        };
        return hasLogoutCleanupObligation(record)
          ? upsertLogoutCleanupRecord(records, record)
          : removeLogoutCleanupRecord(records, userId);
      });
    } catch (error) {
      // A record write failure is reported but never blocks logout: the push
      // row stays removable on the next successful unregister.
      Sentry.captureException(error, {
        tags: { 'error.subsystem': 'auth', 'error.operation': 'write_logout_tombstone' },
      });
    }
  } catch (error) {
    // Never throw by contract: an unexpected failure anywhere in the gather
    // phase must not abort sign-out.
    Sentry.captureException(error, {
      tags: { 'error.subsystem': 'auth', 'error.operation': 'run_logout_cleanup' },
    });
  }
}

function logoutCleanupRecordFor(
  records: readonly LogoutCleanupRecord[],
  owner: LogoutCleanupOwner
): LogoutCleanupRecord | null {
  return records.find(record => record.userId === owner) ?? null;
}

/** Replaces only the record of the same owner; every other record is kept. */
function upsertLogoutCleanupRecord(
  records: readonly LogoutCleanupRecord[],
  record: LogoutCleanupRecord
): LogoutCleanupRecord[] {
  return [...records.filter(existing => existing.userId !== record.userId), record];
}

function uniqueTokens(tokens: readonly string[]): string[] {
  return [...new Set(tokens)];
}

/** The versions deduplicated by the row they name: one token, one session, one version. */
function uniqueRegistrations(
  versions: readonly ObservedRegistrationVersion[]
): ObservedRegistrationVersion[] {
  const seen = new Map<string, ObservedRegistrationVersion>();
  for (const version of versions) {
    seen.set(`${version.token}\u0000${version.sessionId ?? ''}`, version);
  }
  return [...seen.values()];
}

let activityCleanupInFlight: Promise<void> | null = null;

/** Wait for scope cleanup, including its record write, before checking registration safety. */
export async function awaitActivityCleanupSettled(): Promise<void> {
  if (activityCleanupInFlight !== null) {
    await activityCleanupInFlight;
  }
}

/**
 * Unregister the recorded activity tokens (Live Activity / push-to-start) and
 * record a failure, WITHOUT revoking the device session or unregistering the
 * Expo push token (those are logout-only). Never throws by contract.
 *
 * Ordinary activity ends pass `activity` to preserve scope delivery. Account
 * switch (`signIn`) and org switch (`setOrganizationId`) retire the whole scope,
 * where the prior scope's activity tokens must stop receiving APNs before the
 * new scope registers its own. The cached user id is read before any switch
 * clears it, so a failed unregister records the prior account's identity —
 * the same ordering `runLogoutCleanup` relies on. A successful unregister
 * leaves every record untouched. A failure merges this account's pending push
 * cleanup and failed activity tokens so both survive a switch, and leaves the
 * other accounts' records untouched.
 */
export async function unregisterActivityTokensAndTombstone(
  lifetime: ActivityTokenLifetime = 'scope',
  activityToken?: Promise<string | null>
): Promise<void> {
  const previous = activityCleanupInFlight;
  const cleanup = (async () => {
    await Promise.all([previous, runActivityCleanup(previous, lifetime, activityToken)]);
  })();
  activityCleanupInFlight = cleanup;
  try {
    await cleanup;
  } finally {
    if (activityCleanupInFlight === cleanup) {
      activityCleanupInFlight = null;
    }
  }
}

async function runActivityCleanup(
  previous: Promise<void> | null,
  lifetime: ActivityTokenLifetime,
  activityToken?: Promise<string | null>
): Promise<void> {
  try {
    const userId = readCachedUserId(queryClient);
    // Start the unregister now to fence stale registration intent. Serialize
    // only the record merge behind earlier cleanup writes.
    const result = await getGlanceableDelivery().unregisterTokens(lifetime, activityToken);
    await previous;
    if (result.ok) {
      return;
    }
    // Reconciliation must finish with its captured record before this merge
    // adds obligations that its deletion or partial-success rewrite cannot see.
    await chainSave(LOGOUT_CLEANUP_TOMBSTONE_KEY, async () => {
      const read = await readLogoutCleanupStore();
      if (read.status === 'unreadable' || read.status === 'unsupported') {
        return;
      }
      const records = read.status === 'records' ? read.records : [];
      const pending = logoutCleanupRecordFor(records, userId);
      await writeLogoutCleanupRecords(
        upsertLogoutCleanupRecord(records, {
          userId,
          pushTokens: pending?.pushTokens ?? [],
          pushLookupPending: pending?.pushLookupPending ?? false,
          needsActivityUnregister: true,
          activityRegistrations: uniqueRegistrations([
            ...(pending?.needsActivityUnregister ? pending.activityRegistrations : []),
            ...observedRegistrationVersions(result.tokens),
          ]),
          activityTokens: uniqueTokens([
            ...(pending?.needsActivityUnregister ? pending.activityTokens : []),
            ...result.tokens,
          ]),
          failedAt: Date.now(),
        })
      );
    });
  } catch (error) {
    // Never throw: a failed unregister or record write must not block the
    // account or org switch. A locked device refusing the record write is that
    // device state, not a defect, and the record stays for the next attempt.
    if (!isKeychainInteractionRefused(error)) {
      Sentry.captureException(error, {
        tags: {
          'error.subsystem': 'auth',
          'error.operation': 'unregister_activity_tokens',
        },
      });
    }
  }
}
