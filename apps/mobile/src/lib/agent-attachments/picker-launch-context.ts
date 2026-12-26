import * as SecureStore from '@/lib/auth/secure-store';
import * as z from 'zod';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { chainSave } from '@/lib/hooks/save-chain';
import { PICKER_LAUNCH_CONTEXT_KEY, PICKER_RESTORE_RECORD_KEY } from '@/lib/storage-keys';

/**
 * The composer surfaces that can launch an image picker. One named union so the
 * stored launch context, the picker entry points, and the Android recovery hook
 * cannot drift; a surface missing here is a pending result the recovery hook
 * can never match.
 */
const ATTACHMENT_SURFACES = ['agent-new', 'agent-chat', 'agent-picture'] as const;

export type AttachmentSurface = (typeof ATTACHMENT_SURFACES)[number];

/**
 * How long a stored launch context or restore record stays meaningful. Longer
 * than any picker interaction, short enough that a launch whose composer never
 * came back cannot reopen (or attach to) a much later start.
 */
export const PICKER_LAUNCH_CONTEXT_TTL_MS = 10 * 60 * 1000;

export type PickerLaunchContext = {
  userId: string;
  surface: AttachmentSurface;
  sessionId: string | null;
  /**
   * The organization the launching composer was scoped to, when it had one.
   * The agent composers record it, so reopening the composer from a launch
   * lands on the same organization. Null when the composer had none.
   */
  organizationId: string | null;
  launchedAt: number;
};

const pickerLaunchContextSchema = z.object({
  userId: z.string(),
  surface: z.enum(ATTACHMENT_SURFACES),
  sessionId: z.string().nullable(),
  // Written after this field existed: a context stored by an earlier build
  // still reads, it just restores the personal new-session route.
  organizationId: z.string().nullable().default(null),
  launchedAt: z.number(),
});

const pickerLaunchRecordSchema = pickerLaunchContextSchema.extend({
  launchPending: z.boolean(),
  restorePending: z.boolean(),
});

/**
 * One canonical record carries both the Android launch recovery and the
 * app-start composer restore until each side retires its own pending flag.
 */
type StoredPickerLaunchRecord = PickerLaunchContext & {
  launchPending: boolean;
  restorePending: boolean;
};

type ParsedStoredRecord = {
  record: StoredPickerLaunchRecord;
  /**
   * True for a raw context written by an earlier build before the pending
   * flags existed. Its launch side is pending and its restore side lives in
   * the legacy restore key.
   */
  legacy: boolean;
};

function parseStoredContext(raw: string | null): PickerLaunchContext | null {
  if (!raw) {
    return null;
  }
  try {
    const result = pickerLaunchContextSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

const pendingFlagFieldsSchema = z.object({
  launchPending: z.unknown().optional(),
  restorePending: z.unknown().optional(),
});

function hasPendingFlagFields(value: unknown): boolean {
  const result = pendingFlagFieldsSchema.safeParse(value);
  if (!result.success) {
    return false;
  }
  return 'launchPending' in result.data || 'restorePending' in result.data;
}

function parseStoredRecord(raw: string | null): ParsedStoredRecord | null {
  if (!raw) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (hasPendingFlagFields(value)) {
      const result = pickerLaunchRecordSchema.safeParse(value);
      return result.success ? { record: result.data, legacy: false } : null;
    }
    const result = pickerLaunchContextSchema.safeParse(value);
    return result.success
      ? {
          record: { ...result.data, launchPending: true, restorePending: false },
          legacy: true,
        }
      : null;
  } catch {
    return null;
  }
}

function serializeRecord(record: StoredPickerLaunchRecord): string {
  return JSON.stringify({
    userId: record.userId,
    surface: record.surface,
    sessionId: record.sessionId,
    organizationId: record.organizationId,
    launchedAt: record.launchedAt,
    launchPending: record.launchPending,
    restorePending: record.restorePending,
  });
}

async function saveUpdatedRecord(updated: StoredPickerLaunchRecord): Promise<void> {
  await (!updated.launchPending
    ? SecureStore.deleteItemAsync(PICKER_LAUNCH_CONTEXT_KEY)
    : SecureStore.setItemAsync(PICKER_LAUNCH_CONTEXT_KEY, serializeRecord(updated)));
}

function toPickerLaunchContext(record: StoredPickerLaunchRecord): PickerLaunchContext {
  return {
    userId: record.userId,
    surface: record.surface,
    sessionId: record.sessionId,
    organizationId: record.organizationId,
    launchedAt: record.launchedAt,
  };
}

type StoredReadResult = { ok: true; raw: string | null } | { ok: false };

type ReadState = { authEpoch: number; revision: number; launch: number };

async function readRawStoredValue(key: string): Promise<StoredReadResult> {
  try {
    return { ok: true, raw: await SecureStore.getItemAsync(key) };
  } catch {
    return { ok: false };
  }
}

/**
 * Every canonical-record mutation shares sign-out's per-key chain for the key
 * and is fenced by the auth epoch captured at start plus the account-transition
 * flag, so a stale retirement or clear cannot overwrite a newer launch or
 * repopulate the key after sign-out. Failed mutations settle without blocking
 * later ones; revisions detect a consumed record that was replaced since.
 */
let recordRevision = 0;
let launchRevision = 0;

function recordWritesFenced(authEpoch: number): boolean {
  return isSignOutActive() || !isCurrentAuthEpoch(authEpoch);
}

async function enqueueRecordMutation(
  authEpoch: number,
  mutation: () => Promise<void>
): Promise<void> {
  if (recordWritesFenced(authEpoch)) {
    return;
  }
  await chainSave(PICKER_LAUNCH_CONTEXT_KEY, async () => {
    if (recordWritesFenced(authEpoch)) {
      return;
    }
    await mutation();
  });
}

/**
 * Persist the launching composer + account once under the canonical key before
 * the picker opens. The record carries independent `launchPending` and
 * `restorePending` flags; the legacy restore key is never written and is
 * cleared as best-effort cleanup. Any pending background retirement or clear
 * finishes first so its mutation cannot land after this write.
 */
export async function writePickerLaunchRecords(context: PickerLaunchContext): Promise<void> {
  const authEpoch = currentAuthEpoch();
  await enqueueRecordMutation(authEpoch, async () => {
    const record: StoredPickerLaunchRecord = {
      ...context,
      launchPending: true,
      restorePending: true,
    };
    await SecureStore.setItemAsync(PICKER_LAUNCH_CONTEXT_KEY, serializeRecord(record));
    recordRevision += 1;
    launchRevision += 1;
    try {
      await SecureStore.deleteItemAsync(PICKER_RESTORE_RECORD_KEY);
    } catch {
      // Best effort: the canonical record now owns both pending sides.
    }
  });
}

/** Read and parse the stored context. Returns `null` on absence or a bad shape. */
export async function readPickerLaunchContext(): Promise<PickerLaunchContext | null> {
  const result = await readRawStoredValue(PICKER_LAUNCH_CONTEXT_KEY);
  if (!result.ok) {
    return null;
  }
  const parsed = parseStoredRecord(result.raw);
  if (!parsed || !parsed.record.launchPending) {
    return null;
  }
  return toPickerLaunchContext(parsed.record);
}

/**
 * Clear the launch side once Android recovery consumed or discarded it.
 * Leaves a still-pending restore side intact; removes the canonical record
 * only once both sides are cleared. Failures propagate so recovery retries.
 */
export async function clearPickerLaunchContext(): Promise<void> {
  const authEpoch = currentAuthEpoch();
  await enqueueRecordMutation(authEpoch, async () => {
    const raw = await SecureStore.getItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
    if (raw === null) {
      await SecureStore.deleteItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
      return;
    }
    const parsed = parseStoredRecord(raw);
    if (!parsed) {
      await SecureStore.deleteItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
      recordRevision += 1;
      return;
    }
    if (!parsed.record.launchPending) {
      if (!parsed.record.restorePending) {
        await SecureStore.deleteItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
        recordRevision += 1;
      }
      return;
    }
    const updated: StoredPickerLaunchRecord = {
      ...parsed.record,
      launchPending: false,
    };
    if (!updated.restorePending) {
      await SecureStore.deleteItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
      recordRevision += 1;
      return;
    }
    await SecureStore.setItemAsync(PICKER_LAUNCH_CONTEXT_KEY, serializeRecord(updated));
    recordRevision += 1;
  });
}

/**
 * Read and parse the composer record left by a launch, retiring the restore
 * side in the background. Normal starts with nothing pending never touch the
 * store; a stored record is updated best-effort without delaying the caller.
 * Older builds stored a raw context in the legacy key, which is consumed once
 * and deleted.
 */
export async function consumePickerRestoreRecord(): Promise<PickerLaunchContext | null> {
  const readState: ReadState = {
    authEpoch: currentAuthEpoch(),
    revision: recordRevision,
    launch: launchRevision,
  };
  const canonicalRead = await readRawStoredValue(PICKER_LAUNCH_CONTEXT_KEY);
  if (!canonicalRead.ok) {
    return null;
  }
  const canonicalRaw = canonicalRead.raw;
  const canonical = parseStoredRecord(canonicalRaw);
  if (canonical && !canonical.legacy && canonicalRaw !== null) {
    if (!canonical.record.restorePending) {
      return null;
    }
    startBackgroundRestoreRetirement(canonical.record, readState);
    return toPickerLaunchContext(canonical.record);
  }

  const legacyRead = await readRawStoredValue(PICKER_RESTORE_RECORD_KEY);
  if (!legacyRead.ok) {
    return null;
  }
  const legacyRaw = legacyRead.raw;
  if (legacyRaw === null) {
    return null;
  }
  startBackgroundLegacyRestoreRetirement(readState.authEpoch);
  return parseStoredContext(legacyRaw);
}

function isSameLaunch(left: StoredPickerLaunchRecord, right: StoredPickerLaunchRecord): boolean {
  return (
    left.userId === right.userId &&
    left.surface === right.surface &&
    left.sessionId === right.sessionId &&
    left.organizationId === right.organizationId &&
    left.launchedAt === right.launchedAt
  );
}

function startBackgroundRestoreRetirement(
  consumed: StoredPickerLaunchRecord,
  readState: ReadState
): void {
  void enqueueRecordMutation(readState.authEpoch, async () => {
    // A newer launch replaced the consumed record; retiring it would clear
    // state the new launch still owns.
    if (launchRevision !== readState.launch) {
      return;
    }
    try {
      if (recordRevision === readState.revision) {
        const updated: StoredPickerLaunchRecord = {
          ...consumed,
          restorePending: false,
        };
        await saveUpdatedRecord(updated);
        recordRevision += 1;
        return;
      }
      // Another clear changed only this launch's flags; merge with the current
      // record instead of overwriting its launch side from the old snapshot.
      const raw = await SecureStore.getItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
      const parsed = parseStoredRecord(raw);
      if (
        !parsed ||
        parsed.legacy ||
        !parsed.record.restorePending ||
        !isSameLaunch(parsed.record, consumed)
      ) {
        return;
      }
      const updated: StoredPickerLaunchRecord = {
        ...parsed.record,
        restorePending: false,
      };
      await saveUpdatedRecord(updated);
      recordRevision += 1;
    } catch {
      // Best effort: the TTL retires a record that could not be updated.
    }
  });
}

function startBackgroundLegacyRestoreRetirement(authEpoch: number): void {
  void enqueueRecordMutation(authEpoch, async () => {
    try {
      await SecureStore.deleteItemAsync(PICKER_RESTORE_RECORD_KEY);
    } catch {
      // Best effort: the TTL retires a record that could not be deleted.
    }
  });
}

/**
 * Clear the restore side once the app decided what to do with it. Leaves a
 * still-pending launch side intact and removes the canonical record once both
 * sides are cleared; the legacy restore key is deleted as cleanup.
 */
export async function clearPickerRestoreRecord(): Promise<void> {
  const authEpoch = currentAuthEpoch();
  await enqueueRecordMutation(authEpoch, async () => {
    const raw = await SecureStore.getItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
    const parsed = parseStoredRecord(raw);
    if (parsed && !parsed.legacy && parsed.record.restorePending) {
      const updated: StoredPickerLaunchRecord = {
        ...parsed.record,
        restorePending: false,
      };
      await saveUpdatedRecord(updated);
      recordRevision += 1;
    }
    await SecureStore.deleteItemAsync(PICKER_RESTORE_RECORD_KEY);
  });
}
