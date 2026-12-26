import * as SecureStore from '@/lib/auth/secure-store';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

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
  // Incremented whenever a key switch resets the state so callbacks captured
  // during an earlier visit to the same key cannot apply to a newer visit.
  readonly epoch: number;
  readonly filters: AgentSessionFilters;
  readonly saved: SavedFilters;
  // Bumped by an edit or a retry Apply so the save effect writes the latest
  // desired filters even when they return to the snapshot already stored.
  readonly writeRequest: number;
};

function createFilterState(storageKey: string, epoch = 0): FilterState {
  return {
    storageKey,
    epoch,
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
  // Bumped during commit so in-flight work for the old key can never publish
  // or announce once a key switch has committed.
  const keyGenerationRef = useRef(0);
  // Owns one save at a time: each edit or Apply retry bumps the attempt id so a
  // superseded completion cannot announce its failure.
  const saveAttemptRef = useRef(0);
  const startedRequestRef = useRef(0);
  // The newest write request that has committed, so a save failure cannot
  // announce after a newer edit already superseded it.
  const latestRequestRef = useRef(0);

  let current = state;
  if (state.storageKey !== storageKey) {
    current = createFilterState(storageKey, state.epoch + 1);
    setState(current);
  }
  const keyEpoch = current.epoch;
  const latestRequest = current.writeRequest;

  useLayoutEffect(() => {
    keyGenerationRef.current += 1;
    return () => {
      keyGenerationRef.current += 1;
    };
  }, [storageKey]);

  useLayoutEffect(() => {
    latestRequestRef.current = latestRequest;
  }, [latestRequest]);

  useEffect(() => {
    const generation = keyGenerationRef.current;
    const epoch = keyEpoch;
    let active = true;
    startedRequestRef.current = 0;
    const ownsRun = () => active && keyGenerationRef.current === generation;

    const loadFilters = async () => {
      try {
        const loadedFilters = await loadStoredFilters(storageKey);
        if (!ownsRun()) {
          return;
        }
        setState(prev => {
          if (prev.storageKey !== storageKey || prev.epoch !== epoch) {
            return prev;
          }
          if (prev.writeRequest !== 0) {
            // An edit landed while the read was in flight: keep it and record
            // what the read found as the stored snapshot so the save effect
            // writes the person's selection.
            return {
              ...prev,
              saved: { kind: 'ready', stored: loadedFilters },
              writeRequest: sameAgentSessionFilters(prev.filters, loadedFilters)
                ? 0
                : prev.writeRequest,
            };
          }
          return {
            storageKey,
            epoch,
            filters: loadedFilters,
            saved: { kind: 'ready', stored: loadedFilters },
            writeRequest: 0,
          };
        });
      } catch {
        if (!ownsRun()) {
          return;
        }
        setState(prev => {
          if (prev.storageKey !== storageKey || prev.epoch !== epoch) {
            return prev;
          }
          if (prev.writeRequest !== 0) {
            // An edit landed while the failed read was in flight: keep it, and
            // mark it edited so the save effect writes it.
            return {
              ...prev,
              saved: { kind: 'unreadable', edited: true },
            };
          }
          return {
            storageKey,
            epoch,
            filters: createDefaultAgentSessionFilters(),
            saved: { kind: 'unreadable', edited: false },
            writeRequest: 0,
          };
        });
        // The defaults on screen are not what is stored: say the read failed
        // instead of blaming the write that follows it.
        announcingToast.error(i18n.t('common.couldNotLoad'));
      }
    };

    void loadFilters();
    return () => {
      active = false;
    };
  }, [storageKey, keyEpoch]);

  useEffect(() => {
    const epoch = current.epoch;
    const canSave =
      current.storageKey === storageKey &&
      current.saved.kind !== 'loading' &&
      (current.saved.kind !== 'unreadable' || current.saved.edited) &&
      current.writeRequest !== startedRequestRef.current;
    if (!canSave) {
      return;
    }

    const generation = keyGenerationRef.current;
    const request = current.writeRequest;
    saveAttemptRef.current += 1;
    const attempt = saveAttemptRef.current;
    startedRequestRef.current = request;
    const { filters } = current;
    const ownsKey = () => keyGenerationRef.current === generation;
    const ownsAttempt = () =>
      ownsKey() &&
      saveAttemptRef.current === attempt &&
      startedRequestRef.current === request &&
      latestRequestRef.current === request;

    const saveFilters = async () => {
      try {
        // `setAccountMetadata` already serializes its writes per key.
        await setAccountMetadata(storageKey, JSON.stringify(filters));
        if (!ownsKey()) {
          return;
        }
        // A superseded write still changed the store when it succeeded, so
        // record its value: a later Apply must not trust a pre-write snapshot
        // and skip retrying a newer write that failed.
        setState(prev => {
          if (prev.storageKey !== storageKey || prev.epoch !== epoch) {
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
      const epoch = current.epoch;
      if (!sameAgentSessionFilters(next, current.filters)) {
        setState(prev => {
          if (prev.storageKey !== storageKey || prev.epoch !== epoch) {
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
      if (current.saved.kind === 'loading') {
        /* Repeating what is already on screen while the read is pending is not
           an edit; the pending read still owns what comes next. */
        return;
      }
      /* The draft is what is already on screen. That is only a no-op when the
         store is known to hold it: a write that failed leaves the value it was
         meant to replace, and Apply is the person asking to try again. */
      const known = current.saved;
      const storeHoldsThem =
        known.kind === 'ready' ? sameAgentSessionFilters(known.stored, next) : !known.edited;
      if (storeHoldsThem) {
        return;
      }
      setState(prev => {
        if (prev.storageKey !== storageKey || prev.epoch !== epoch) {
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
