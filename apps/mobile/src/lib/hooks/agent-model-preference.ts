import { z } from 'zod';

import { type ModelOption } from '@/lib/hooks/use-available-models';

export type ModelPreferenceEntry = { model: string; variant: string };
export type StoredModelPreference = Record<string, ModelPreferenceEntry>;
/**
 * The stored entry, with the optional pending-sync marker for a local change
 * that still needs a server save, and the local-only marker for a
 * per-organization default that must stay local and out of server
 * reconciliation.
 */
export type StoredModelPreferenceRecordEntry = ModelPreferenceEntry & {
  pendingSync?: true;
  localOnly?: true;
};
export type StoredModelPreferenceRecord = Record<string, StoredModelPreferenceRecordEntry>;
export type ModelPreferenceSelection = { model: string; variant?: string };

const modelPreferenceEntrySchema = z.object({
  model: z.string(),
  variant: z.string(),
  pendingSync: z.unknown().optional(),
  localOnly: z.unknown().optional(),
});
const rawStoredModelPreferenceSchema = z.record(z.string(), z.unknown());

export function contextKey(organizationId?: string): string {
  return organizationId ?? 'personal';
}

export function toPublicModelPreferenceEntry(entry: ModelPreferenceEntry): ModelPreferenceEntry {
  return { model: entry.model, variant: entry.variant };
}

export function toPublicStoredModelPreference(
  record: StoredModelPreferenceRecord
): StoredModelPreference {
  return Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [key, toPublicModelPreferenceEntry(entry)])
  );
}

export function selectionFromModelPreferenceEntry(
  entry: ModelPreferenceEntry
): ModelPreferenceSelection {
  return entry.variant ? { model: entry.model, variant: entry.variant } : { model: entry.model };
}

/**
 * Parses the persisted map while keeping the pending-sync and local-only
 * markers for the store and the reconciliation path. Readers outside the store
 * use {@link parseStoredModelPreference}, which strips the markers.
 */
export function parseStoredModelPreferenceRecord(raw: string | null): StoredModelPreferenceRecord {
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const shape = rawStoredModelPreferenceSchema.safeParse(parsed);
    if (!shape.success) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(shape.data).flatMap<[string, StoredModelPreferenceRecordEntry]>(
        ([key, value]) => {
          const entry = modelPreferenceEntrySchema.safeParse(value);
          if (!entry.success) {
            return [];
          }
          const normalized: StoredModelPreferenceRecordEntry = {
            model: entry.data.model,
            variant: entry.data.variant,
            ...(entry.data.pendingSync === true ? { pendingSync: true as const } : {}),
            ...(entry.data.localOnly === true ? { localOnly: true as const } : {}),
          };
          return [[key, normalized]];
        }
      )
    );
  } catch {
    return {};
  }
}

export function serializeStoredModelPreferenceRecord(record: StoredModelPreferenceRecord): string {
  const serialized: Record<string, StoredModelPreferenceRecordEntry> = {};
  for (const [key, entry] of Object.entries(record)) {
    serialized[key] = {
      model: entry.model,
      variant: entry.variant,
      ...(entry.pendingSync === true ? { pendingSync: true as const } : {}),
      ...(entry.localOnly === true ? { localOnly: true as const } : {}),
    };
  }
  return JSON.stringify(serialized);
}

export function parseStoredModelPreference(raw: string | null): StoredModelPreference {
  return toPublicStoredModelPreference(parseStoredModelPreferenceRecord(raw));
}

export function resolveModelForContext(
  stored: StoredModelPreference,
  context: string,
  options: ModelOption[]
): ModelPreferenceEntry | undefined {
  const entry = stored[context];
  if (!entry) {
    return undefined;
  }
  const match = options.find(o => o.id === entry.model);
  if (!match) {
    return undefined;
  }
  if (entry.variant && !match.variants.includes(entry.variant)) {
    return { model: match.id, variant: match.variants[0] ?? '' };
  }
  return { model: entry.model, variant: entry.variant };
}
