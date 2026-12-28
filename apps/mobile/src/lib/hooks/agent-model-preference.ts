import { z } from 'zod';

import { type ModelOption } from '@/lib/hooks/use-available-models';

export type ModelPreferenceEntry = { model: string; variant: string };
export type StoredModelPreference = Record<string, ModelPreferenceEntry>;
export type LastSelectedModel = { model: string; variant?: string };

export type ReconciledModelPreference = {
  /** The selection that wins for the current context, canonical server first. */
  selection: ModelPreferenceEntry | null;
  source: 'server' | 'local' | 'none';
  /** The canonical server selection to mirror into the local context cache. */
  mirror: ModelPreferenceEntry | null;
  /** A legacy personal local selection to promote when the server has none. */
  promote: ModelPreferenceEntry | null;
};

const modelPreferenceEntrySchema = z.object({ model: z.string(), variant: z.string() });
const rawStoredModelPreferenceSchema = z.record(z.string(), z.unknown());

export function contextKey(organizationId?: string): string {
  return organizationId ?? 'personal';
}

export function parseStoredModelPreference(raw: string | null): StoredModelPreference {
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
      Object.entries(shape.data).flatMap<[string, ModelPreferenceEntry]>(([key, value]) => {
        const entry = modelPreferenceEntrySchema.safeParse(value);
        return entry.success ? [[key, entry.data]] : [];
      })
    );
  } catch {
    return {};
  }
}

function resolveModelEntry(
  entry: ModelPreferenceEntry,
  options: ModelOption[]
): ModelPreferenceEntry | undefined {
  const match = options.find(o => o.id === entry.model);
  if (!match) {
    return undefined;
  }
  if (entry.variant && !match.variants.includes(entry.variant)) {
    return { model: match.id, variant: match.variants[0] ?? '' };
  }
  return { model: entry.model, variant: entry.variant };
}

export function resolveModelForContext(
  stored: StoredModelPreference,
  context: string,
  options: ModelOption[]
): ModelPreferenceEntry | undefined {
  const entry = stored[context];
  return entry ? resolveModelEntry(entry, options) : undefined;
}

function resolveServerEntry(
  selection: LastSelectedModel,
  options?: ModelOption[]
): ModelPreferenceEntry | undefined {
  if (!options) {
    return { model: selection.model, variant: selection.variant ?? '' };
  }
  const match = options.find(o => o.id === selection.model);
  if (!match) {
    return undefined;
  }
  const variant =
    selection.variant && match.variants.includes(selection.variant)
      ? selection.variant
      : (match.variants[0] ?? '');
  return { model: match.id, variant };
}

/**
 * Reconcile the canonical server last-selected preference with the local
 * per-context cache. A successful server read wins and mirrors its selection
 * into the local cache; when the server read fails or has no usable selection,
 * the local entry remains the fallback. Only a legacy personal local entry is
 * promoted to the server when the server has no selection, so an
 * organization-scoped fallback never overwrites another organization's global
 * server choice.
 */
export function reconcileModelPreference(input: {
  lastSelected: LastSelectedModel | null;
  serverAvailable: boolean;
  stored: StoredModelPreference;
  organizationId: string | undefined;
  options?: ModelOption[];
}): ReconciledModelPreference {
  const { lastSelected, serverAvailable, stored, organizationId, options } = input;
  const localRaw = stored[contextKey(organizationId)];
  let localEntry: ModelPreferenceEntry | undefined = undefined;
  if (localRaw) {
    localEntry = options ? resolveModelEntry(localRaw, options) : localRaw;
  }
  const serverEntry =
    serverAvailable && lastSelected !== null
      ? resolveServerEntry(lastSelected, options)
      : undefined;
  if (serverEntry) {
    return { selection: serverEntry, source: 'server', mirror: serverEntry, promote: null };
  }
  if (localEntry) {
    const promote =
      serverAvailable && lastSelected === null && organizationId === undefined ? localEntry : null;
    return { selection: localEntry, source: 'local', mirror: null, promote };
  }
  return { selection: null, source: 'none', mirror: null, promote: null };
}
