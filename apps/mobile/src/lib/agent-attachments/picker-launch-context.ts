import * as SecureStore from '@/lib/auth/secure-store';
import * as z from 'zod';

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

/**
 * The canonical stored record: one launch context plus whether a start still
 * needs to reopen its composer for it. Records written before the restore bit
 * existed leave it undefined: their restore eligibility lived only in the
 * legacy restore key, so reading them checks that key once before retiring it.
 */
const storedPickerLaunchRecordSchema = pickerLaunchContextSchema.extend({
  restorePending: z.boolean().optional(),
});

type StoredPickerLaunchRecord = {
  context: PickerLaunchContext;
  restorePending: boolean | undefined;
};

function parseStoredRecord(raw: string | null): StoredPickerLaunchRecord | null {
  if (!raw) {
    return null;
  }
  try {
    const result = storedPickerLaunchRecordSchema.safeParse(JSON.parse(raw));
    if (!result.success) {
      return null;
    }
    const { restorePending, ...context } = result.data;
    return { context, restorePending };
  } catch {
    return null;
  }
}

async function readLegacyPickerLaunchContext(): Promise<PickerLaunchContext | null> {
  try {
    const raw = await SecureStore.getItemAsync(PICKER_RESTORE_RECORD_KEY);
    return parseStoredRecord(raw)?.context ?? null;
  } catch {
    return null;
  }
}

/**
 * Persist the launching composer + account once under the canonical key before
 * the picker opens. The stale legacy restore copy is cleaned up best-effort and
 * never blocks or duplicates the launch. Any background retirement of an older
 * restore record is awaited first so its write cannot land after this launch.
 */
export async function writePickerLaunchRecords(context: PickerLaunchContext): Promise<void> {
  if (pendingRestoreRecordRetirement !== null) {
    await waitForPendingRestoreRecordRetirement();
  }
  await SecureStore.setItemAsync(
    PICKER_LAUNCH_CONTEXT_KEY,
    JSON.stringify({ ...context, restorePending: true })
  );
  void clearLegacyPickerRestoreRecord();
}

async function clearLegacyPickerRestoreRecord(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(PICKER_RESTORE_RECORD_KEY);
  } catch {
    // Best effort: the legacy key is never written again.
  }
}

/**
 * Read and parse the stored context. Returns `null` on absence or a bad shape.
 * Falls back to the legacy restore record only when no canonical record exists.
 */
export async function readPickerLaunchContext(): Promise<PickerLaunchContext | null> {
  let raw: string | null = null;
  try {
    raw = await SecureStore.getItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
  } catch {
    return null;
  }
  if (raw !== null) {
    return parseStoredRecord(raw)?.context ?? null;
  }
  return readLegacyPickerLaunchContext();
}

/** Remove the stored context once it has been consumed or discarded. */
export async function clearPickerLaunchContext(): Promise<void> {
  if (pendingRestoreRecordRetirement !== null) {
    await waitForPendingRestoreRecordRetirement();
  }
  const results = await Promise.allSettled([
    SecureStore.deleteItemAsync(PICKER_LAUNCH_CONTEXT_KEY),
    SecureStore.deleteItemAsync(PICKER_RESTORE_RECORD_KEY),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}

/**
 * Read and parse the launch record left by a picker launch, clearing only its
 * restore eligibility so Android pending-result recovery can still read the
 * launch context afterwards. Normal starts with no pending restore never touch
 * the store. A legacy pending restore record is returned and retired in the
 * background.
 */
export async function consumePickerRestoreRecord(): Promise<PickerLaunchContext | null> {
  let canonicalRaw: string | null = null;
  try {
    canonicalRaw = await SecureStore.getItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
  } catch {
    return null;
  }
  if (canonicalRaw !== null) {
    if (inFlightCanonicalConsumption === canonicalRaw) {
      return null;
    }
    const record = parseStoredRecord(canonicalRaw);
    if (record === null) {
      startRetireMalformedCanonicalRecord(canonicalRaw);
      return null;
    }
    if (record.restorePending === false) {
      return null;
    }
    if (record.restorePending === undefined) {
      let legacyRaw: string | null = null;
      try {
        legacyRaw = await SecureStore.getItemAsync(PICKER_RESTORE_RECORD_KEY);
      } catch {
        return null;
      }
      if (legacyRaw === null) {
        return null;
      }
      if (parseStoredRecord(legacyRaw) === null) {
        startRetireLegacyPickerRestoreRecord();
        return null;
      }
      startMarkPickerRestoreConsumed(canonicalRaw);
      startRetireLegacyPickerRestoreRecord();
      return record.context;
    }
    startMarkPickerRestoreConsumed(canonicalRaw);
    return record.context;
  }

  let legacyRaw: string | null = null;
  try {
    legacyRaw = await SecureStore.getItemAsync(PICKER_RESTORE_RECORD_KEY);
  } catch {
    return null;
  }
  if (legacyRaw === null) {
    return null;
  }
  startRetireLegacyPickerRestoreRecord();
  return parseStoredRecord(legacyRaw)?.context ?? null;
}

/**
 * Tracks the in-flight best-effort retirement/marking so a later launch write
 * can wait for it instead of racing the write and losing or downgrading the
 * fresh launch.
 */
type PendingRestoreRecordRetirement = { promise: Promise<void> };

let pendingRestoreRecordRetirement: PendingRestoreRecordRetirement | null = null;
let inFlightCanonicalConsumption: string | null = null;

function scheduleRestoreRetirement(operation: () => Promise<void>): void {
  const previousRetirement = pendingRestoreRecordRetirement?.promise ?? null;
  const pending: PendingRestoreRecordRetirement = { promise: Promise.resolve() };
  pendingRestoreRecordRetirement = pending;
  const run = async (): Promise<void> => {
    if (previousRetirement !== null) {
      await previousRetirement;
    }
    try {
      await operation();
    } catch {
      // Best effort: the TTL retires a record that could not be updated.
    }
    if (pendingRestoreRecordRetirement === pending) {
      pendingRestoreRecordRetirement = null;
    }
  };
  pending.promise = run();
}

function startMarkPickerRestoreConsumed(rawSnapshot: string): void {
  inFlightCanonicalConsumption = rawSnapshot;
  scheduleRestoreRetirement(async () => {
    try {
      await markPickerRestoreConsumed(rawSnapshot);
    } finally {
      if (inFlightCanonicalConsumption === rawSnapshot) {
        inFlightCanonicalConsumption = null;
      }
    }
  });
}

function startRetireLegacyPickerRestoreRecord(): void {
  scheduleRestoreRetirement(async () => {
    try {
      await SecureStore.deleteItemAsync(PICKER_RESTORE_RECORD_KEY);
    } catch {
      // Best effort: the TTL retires a record that could not be deleted.
    }
  });
}

function startRetireMalformedCanonicalRecord(rawSnapshot: string): void {
  scheduleRestoreRetirement(async () => {
    try {
      const currentRaw = await SecureStore.getItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
      if (currentRaw !== rawSnapshot) {
        return;
      }
      await SecureStore.deleteItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
    } catch {
      // Best effort: a malformed record stays inert until overwritten or cleared.
    }
  });
}

async function waitForPendingRestoreRecordRetirement(): Promise<void> {
  const pendingRetirement = pendingRestoreRecordRetirement;
  if (pendingRetirement === null) {
    return;
  }
  await pendingRetirement.promise;
  await waitForPendingRestoreRecordRetirement();
}

/**
 * Clear restore eligibility in place, but only if the record is still the one
 * that was consumed: a newer launch must never be erased or downgraded.
 */
async function markPickerRestoreConsumed(rawSnapshot: string): Promise<void> {
  const currentRaw = await SecureStore.getItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
  if (currentRaw !== rawSnapshot) {
    return;
  }
  const record = parseStoredRecord(currentRaw);
  if (record === null || record.restorePending === false) {
    return;
  }
  await SecureStore.setItemAsync(
    PICKER_LAUNCH_CONTEXT_KEY,
    JSON.stringify({ ...record.context, restorePending: false })
  );
}

/**
 * Clear restore eligibility for the composer once the app decided what to do
 * with the launch, leaving the launch context available for pending-result
 * recovery. Any legacy restore record is deleted.
 */
export async function clearPickerRestoreRecord(): Promise<void> {
  if (pendingRestoreRecordRetirement !== null) {
    await waitForPendingRestoreRecordRetirement();
  }
  const results = await Promise.allSettled([
    clearCanonicalRestoreEligibility(),
    SecureStore.deleteItemAsync(PICKER_RESTORE_RECORD_KEY),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}

async function clearCanonicalRestoreEligibility(): Promise<void> {
  const raw = await SecureStore.getItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
  if (raw === null) {
    return;
  }
  await markPickerRestoreConsumed(raw);
}
