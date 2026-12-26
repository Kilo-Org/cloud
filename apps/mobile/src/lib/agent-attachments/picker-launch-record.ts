import * as SecureStore from '@/lib/auth/secure-store';
import * as z from 'zod';

import { PICKER_LAUNCH_CONTEXT_KEY } from '@/lib/storage-keys';

/**
 * The composer surfaces that can launch an image picker. One named union so the
 * stored launch context, the picker entry points, and the Android recovery hook
 * cannot drift; a surface missing here is a pending result the recovery hook
 * can never match.
 */
const ATTACHMENT_SURFACES = ['agent-new', 'agent-chat', 'agent-picture'] as const;

export type AttachmentSurface = (typeof ATTACHMENT_SURFACES)[number];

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
export type StoredPickerLaunchRecord = PickerLaunchContext & {
  launchPending: boolean;
  restorePending: boolean;
};

export type ParsedStoredRecord = {
  record: StoredPickerLaunchRecord;
  /**
   * True for a raw context written by an earlier build before the pending
   * flags existed. Its launch side is pending and its restore side lives in
   * the legacy restore key.
   */
  legacy: boolean;
};

export function parseStoredContext(raw: string | null): PickerLaunchContext | null {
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

export function parseStoredRecord(raw: string | null): ParsedStoredRecord | null {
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

export function serializeRecord(record: StoredPickerLaunchRecord): string {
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

export async function saveUpdatedRecord(updated: StoredPickerLaunchRecord): Promise<void> {
  await (!updated.launchPending
    ? SecureStore.deleteItemAsync(PICKER_LAUNCH_CONTEXT_KEY)
    : SecureStore.setItemAsync(PICKER_LAUNCH_CONTEXT_KEY, serializeRecord(updated)));
}

export function toPickerLaunchContext(record: StoredPickerLaunchRecord): PickerLaunchContext {
  return {
    userId: record.userId,
    surface: record.surface,
    sessionId: record.sessionId,
    organizationId: record.organizationId,
    launchedAt: record.launchedAt,
  };
}

export type StoredReadResult = { ok: true; raw: string | null } | { ok: false };

export async function readRawStoredValue(key: string): Promise<StoredReadResult> {
  try {
    return { ok: true, raw: await SecureStore.getItemAsync(key) };
  } catch {
    return { ok: false };
  }
}
