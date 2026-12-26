import * as SecureStore from '@/lib/auth/secure-store';
import { useCallback, useEffect, useRef, useState } from 'react';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { setAccountMetadata } from '@/lib/auth/account-metadata-write';
import {
  type AgentSessionFilters,
  countActiveSessionFilters,
  createDefaultAgentSessionFilters,
  parseStoredAgentSessionFilters,
  sameAgentSessionFilters,
} from '@/lib/agent-session-filters';

async function loadStoredFilters(storageKey: string): Promise<AgentSessionFilters> {
  const raw = await SecureStore.getItemAsync(storageKey);
  return parseStoredAgentSessionFilters(raw) ?? createDefaultAgentSessionFilters();
}

/**
 * Where the persisted filters are in their life for this storage key.
 *
 * `unreadable` means the read failed: the defaults on screen are not the stored
 * value, so nothing may be written until the person edits them. `edited` records
 * that they have since changed something, which makes a write legitimate.
 */
type SavedFilters =
  | { readonly kind: 'loading' }
  | { readonly kind: 'unreadable'; readonly edited: boolean }
  | { readonly kind: 'ready'; readonly stored: AgentSessionFilters };

/**
 * Filters and persistence lifecycle for one storage key. Keeping the key in the
 * state makes a key change start from loading defaults rather than the previous
 * key's filters.
 */
type FilterState = {
  readonly storageKey: string;
  readonly filters: AgentSessionFilters;
  readonly saved: SavedFilters;
  // Bumped by an edit or a retry Apply so the save effect writes the latest
  // desired filters even when they return to the snapshot already stored.
  readonly writeRequest: number;
};

function createFilterState(storageKey: string): FilterState {
  return {
    storageKey,
    filters: createDefaultAgentSessionFilters(),
    saved: { kind: 'loading' },
    writeRequest: 0,
  };
}

/**
 * Persisted narrowing filters for one session-list page. The storage key is a
 * parameter because the live and history pages filter separate lists and must
 * not share a record.
 */
export function usePersistedAgentSessionFilters(storageKey: string) {
  const [state, setState] = useState<FilterState>(() => createFilterState(storageKey));
  // Bumped by the load effect's cleanup so in-flight work for the old key can
  // never publish into the new key, even before the new load settles.
  const keyGenerationRef = useRef(0);
  // Owns one save at a time: each edit, Apply retry, key change, or newer effect
  // run invalidates the completion of the save it supersedes.
  const saveAttemptRef = useRef(0);
  const startedRequestRef = useRef(0);

  let current = state;
  if (state.storageKey !== storageKey) {
    current = createFilterState(storageKey);
    setState(current);
  }

  useEffect(() => {
    const generation = keyGenerationRef.current;
    startedRequestRef.current = 0;

    const loadFilters = async () => {
      try {
        const loadedFilters = await loadStoredFilters(storageKey);
        if (keyGenerationRef.current !== generation) {
          return;
        }
        setState(prev =>
          prev.storageKey !== storageKey
            ? prev
            : {
                storageKey,
                filters: loadedFilters,
                saved: { kind: 'ready', stored: loadedFilters },
                writeRequest: 0,
              }
        );
      } catch {
        if (keyGenerationRef.current !== generation) {
          return;
        }
        setState(prev =>
          prev.storageKey !== storageKey
            ? prev
            : {
                storageKey,
                filters: createDefaultAgentSessionFilters(),
                saved: { kind: 'unreadable', edited: false },
                writeRequest: 0,
              }
        );
        // The defaults on screen are not what is stored: say the read failed
        // instead of blaming the write that follows it.
        announcingToast.error(i18n.t('common.couldNotLoad'));
      }
    };

    void loadFilters();

    return () => {
      keyGenerationRef.current += 1;
    };
  }, [storageKey]);

  useEffect(() => {
    const canSave =
      current.storageKey === storageKey &&
      current.saved.kind !== 'loading' &&
      (current.saved.kind !== 'unreadable' || current.saved.edited) &&
      current.writeRequest !== startedRequestRef.current;
    if (!canSave) {
      return () => undefined;
    }

    const generation = keyGenerationRef.current;
    const request = current.writeRequest;
    saveAttemptRef.current += 1;
    const attempt = saveAttemptRef.current;
    startedRequestRef.current = request;
    const { filters } = current;
    const ownsAttempt = () =>
      saveAttemptRef.current === attempt &&
      startedRequestRef.current === request &&
      keyGenerationRef.current === generation;

    const saveFilters = async () => {
      try {
        // `setAccountMetadata` already serializes its writes per key.
        await setAccountMetadata(storageKey, JSON.stringify(filters));
        if (!ownsAttempt()) {
          return;
        }
        setState(prev => {
          if (prev.storageKey !== storageKey || !ownsAttempt()) {
            return prev;
          }
          return { ...prev, saved: { kind: 'ready', stored: filters } };
        });
      } catch {
        if (!ownsAttempt()) {
          return;
        }
        // Keep the in-memory filters so the session still works, but the
        // change won't survive relaunch — tell the user so it's not a silent
        // surprise later. The saved state stays as it was, so a later edit
        // retries the write.
        announcingToast.error(i18n.t('common.couldNotSaveSetting'));
      }
    };

    void saveFilters();

    return () => {
      if (saveAttemptRef.current === attempt) {
        saveAttemptRef.current += 1;
      }
    };
  }, [current, storageKey]);

  /*
   * A load that could not read the stored filters leaves the defaults on
   * screen, and the filter sheet's Apply sends its draft whether or not the
   * person changed it. Only a real change may mark the filters edited: a no-op
   * Apply would otherwise write those defaults over the record the read could
   * not load, which is the overwrite this state exists to prevent.
   */
  const applyFilters = useCallback(
    (next: AgentSessionFilters) => {
      if (!sameAgentSessionFilters(next, current.filters)) {
        setState(prev => {
          if (prev.storageKey !== storageKey) {
            return prev;
          }
          return {
            ...prev,
            filters: next,
            writeRequest: prev.writeRequest + 1,
            saved:
              prev.saved.kind === 'unreadable' ? { kind: 'unreadable', edited: true } : prev.saved,
          };
        });
        return;
      }
      /* The draft is what is already on screen. That is only a no-op when the
         store is known to hold it: a write that failed leaves the value it was
         meant to replace, and Apply is the person asking to try again. */
      const known =
        current.saved.kind === 'ready' || current.saved.kind === 'unreadable'
          ? current.saved
          : undefined;
      const storeHoldsThem =
        known !== undefined &&
        (known.kind === 'ready' ? sameAgentSessionFilters(known.stored, next) : !known.edited);
      if (storeHoldsThem) {
        return;
      }
      setState(prev => {
        if (prev.storageKey !== storageKey) {
          return prev;
        }
        return { ...prev, writeRequest: prev.writeRequest + 1 };
      });
    },
    [current, storageKey]
  );

  const setFilters = applyFilters;

  const clearFilters = useCallback(() => {
    applyFilters(createDefaultAgentSessionFilters());
  }, [applyFilters]);

  return {
    platformFilter: current.filters.platformFilter,
    projectFilter: current.filters.projectFilter,
    activeFilterCount: countActiveSessionFilters(current.filters),
    hasLoaded: current.saved.kind !== 'loading',
    setFilters,
    clearFilters,
  };
}
