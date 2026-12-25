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

async function readStoredContext(key: string): Promise<PickerLaunchContext | null> {
  try {
    return parseStoredContext(await SecureStore.getItemAsync(key));
  } catch {
    return null;
  }
}

/**
 * Persist the launching composer + account and the restore record beside it
 * before the picker opens. Both writes share one serialized value and start
 * together; both are waited on before reporting the first failure so a partial
 * write cannot race with a later clear. Any background retirement of an older
 * restore record is awaited first so its delete cannot land after this write.
 */
export async function writePickerLaunchRecords(context: PickerLaunchContext): Promise<void> {
  if (pendingRestoreRecordRetirement !== null) {
    await waitForPendingRestoreRecordRetirement();
  }
  const serialized = JSON.stringify(context);
  const results = await Promise.allSettled([
    SecureStore.setItemAsync(PICKER_LAUNCH_CONTEXT_KEY, serialized),
    SecureStore.setItemAsync(PICKER_RESTORE_RECORD_KEY, serialized),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}

/** Read and parse the stored context. Returns `null` on absence or a bad shape. */
export async function readPickerLaunchContext(): Promise<PickerLaunchContext | null> {
  const context = await readStoredContext(PICKER_LAUNCH_CONTEXT_KEY);
  return context;
}

/** Remove the stored context once it has been consumed or discarded. */
export async function clearPickerLaunchContext(): Promise<void> {
  await SecureStore.deleteItemAsync(PICKER_LAUNCH_CONTEXT_KEY);
}

/**
 * Read and parse the composer record left by a launch, retiring any stored
 * value in the background. Normal starts with no stored record never touch the
 * store; a stored record is deleted best-effort without delaying the caller.
 */
export async function consumePickerRestoreRecord(): Promise<PickerLaunchContext | null> {
  let raw: string | null = null;
  try {
    raw = await SecureStore.getItemAsync(PICKER_RESTORE_RECORD_KEY);
  } catch {
    return null;
  }
  if (raw === null) {
    return null;
  }
  startRetirePickerRestoreRecord();
  return parseStoredContext(raw);
}

/**
 * Tracks the in-flight best-effort delete so a later launch write can wait for
 * it instead of racing the delete and losing the fresh restore record.
 */
type PendingRestoreRecordRetirement = { promise: Promise<void> };

let pendingRestoreRecordRetirement: PendingRestoreRecordRetirement | null = null;

function startRetirePickerRestoreRecord(): void {
  const previousRetirement = pendingRestoreRecordRetirement?.promise ?? null;
  const pending: PendingRestoreRecordRetirement = { promise: Promise.resolve() };
  pendingRestoreRecordRetirement = pending;
  const run = async (): Promise<void> => {
    if (previousRetirement !== null) {
      await previousRetirement;
    }
    await retirePickerRestoreRecord();
    if (pendingRestoreRecordRetirement === pending) {
      pendingRestoreRecordRetirement = null;
    }
  };
  pending.promise = run();
}

async function waitForPendingRestoreRecordRetirement(): Promise<void> {
  const pendingRetirement = pendingRestoreRecordRetirement;
  if (pendingRetirement === null) {
    return;
  }
  await pendingRetirement.promise;
  await waitForPendingRestoreRecordRetirement();
}

async function retirePickerRestoreRecord(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(PICKER_RESTORE_RECORD_KEY);
  } catch {
    // Best effort: the TTL retires a record that could not be deleted.
  }
}

/** Remove the composer record once the app decided what to do with it. */
export async function clearPickerRestoreRecord(): Promise<void> {
  await SecureStore.deleteItemAsync(PICKER_RESTORE_RECORD_KEY);
}
