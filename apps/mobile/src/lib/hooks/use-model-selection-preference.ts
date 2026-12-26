import { useCallback, useEffect, useMemo } from 'react';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  contextKey,
  type LastSelectedModel,
  type ModelPreferenceEntry,
  reconcileModelPreference,
} from '@/lib/hooks/agent-model-preference';
import { type ModelOption } from '@/lib/hooks/use-available-models';
import { useModelPreferences } from '@/lib/hooks/use-model-preferences';
import { usePersistedAgentModel } from '@/lib/hooks/use-persisted-agent-model';

/** Promotions already sent this process lifetime, so two mounted pickers do not both write. */
const attemptedPromotions = new Set<string>();

type ModelSelectionPreference = {
  /** The reconciled last-selected model, server first with local fallback. */
  lastSelected: ModelPreferenceEntry | null;
  source: 'server' | 'local' | 'none';
  isLoading: boolean;
  hasLoaded: boolean;
  /** Write one pick to both the local cache and the server canonical row. */
  saveModel: (selection: LastSelectedModel) => void;
};

/**
 * The single owner of the last-selected model choice. The server row is
 * canonical when its read succeeds; the local per-context SecureStore map stays
 * a backward-compatible cache and offline/legacy fallback. A successful server
 * read mirrors into the current context's cache, and a legacy personal local
 * entry is promoted through the same serialized mutation when the server has no
 * selection.
 */
export function useModelSelectionPreference(
  organizationId: string | undefined,
  options: { enabled?: boolean; models?: ModelOption[] } = {}
): ModelSelectionPreference {
  const { enabled = true, models } = options;
  const { isSuccess, isLoading, lastSelected, setLastSelected } = useModelPreferences(
    organizationId,
    { enabled }
  );
  const persisted = usePersistedAgentModel();
  const stored = persisted.stored;
  const hasLoaded = persisted.hasLoaded;
  const savePersisted = persisted.saveModel;

  const reconciled = useMemo(
    () =>
      reconcileModelPreference({
        lastSelected: lastSelected ?? null,
        serverAvailable: isSuccess,
        stored,
        organizationId,
        ...(models === undefined ? {} : { options: models }),
      }),
    [isSuccess, lastSelected, organizationId, models, stored]
  );

  const context = contextKey(organizationId);
  const { mirror, promote } = reconciled;

  useEffect(() => {
    if (isSignOutActive() || !hasLoaded || mirror === null) {
      return;
    }
    const current = stored[context];
    if (current?.model === mirror.model && current.variant === mirror.variant) {
      return;
    }
    savePersisted(organizationId, mirror);
  }, [hasLoaded, mirror, stored, context, organizationId, savePersisted]);

  useEffect(() => {
    if (isSignOutActive() || !hasLoaded || promote === null) {
      return;
    }
    const key = `${currentAuthEpoch()}:${context}:${promote.model}:${promote.variant}`;
    if (attemptedPromotions.has(key)) {
      return;
    }
    attemptedPromotions.add(key);
    setLastSelected(
      promote.variant
        ? { model: promote.model, variant: promote.variant }
        : { model: promote.model }
    );
  }, [hasLoaded, promote, context, setLastSelected]);

  const saveModel = useCallback(
    (selection: LastSelectedModel) => {
      savePersisted(organizationId, {
        model: selection.model,
        variant: selection.variant ?? '',
      });
      setLastSelected(
        selection.variant
          ? { model: selection.model, variant: selection.variant }
          : { model: selection.model }
      );
    },
    [organizationId, savePersisted, setLastSelected]
  );

  return {
    lastSelected: reconciled.selection,
    source: reconciled.source,
    isLoading,
    hasLoaded,
    saveModel,
  };
}
