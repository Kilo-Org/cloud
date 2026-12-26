import { useCallback, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner-native';

import { chainSave } from '@/lib/hooks/save-chain';

import {
  DEFAULT_KEY_BAR_LAYOUT,
  type KeyBarLayout,
  type KeyBarLayoutSave,
  loadKeyBarLayout,
  moveKeyBarKey,
  moveKeyBarKeyTo,
  resetKeyBarLayout,
  saveKeyBarLayout,
  setKeyBarKeyHidden,
  settleKeyBarLayoutSave,
  startKeyBarLayoutSave,
} from './key-bar';
import { type TerminalKeyId } from './terminal-keys';

const SAVE_KEY = 'ssh-key-bar';

type KeyBarLayoutStatus = 'loading' | 'ready' | 'error';

type KeyBarLayoutSnapshot = Readonly<{
  layout: KeyBarLayout;
  status: KeyBarLayoutStatus;
}>;

type KeyBarLayoutLoad = { kind: 'idle' } | { kind: 'pending'; token: number } | { kind: 'settled' };

export type KeyBarLayoutState = Readonly<{
  layout: KeyBarLayout;
  status: KeyBarLayoutStatus;
  setHidden: (id: TerminalKeyId, hidden: boolean) => void;
  move: (id: TerminalKeyId, offset: -1 | 1) => void;
  moveTo: (from: number, to: number) => void;
  restoreDefault: () => void;
  retry: () => void;
}>;

const INITIAL_SNAPSHOT: KeyBarLayoutSnapshot = {
  layout: DEFAULT_KEY_BAR_LAYOUT,
  status: 'loading',
};

const INITIAL_SAVE: KeyBarLayoutSave = {
  shown: DEFAULT_KEY_BAR_LAYOUT,
  persisted: DEFAULT_KEY_BAR_LAYOUT,
  generation: 0,
};

let snapshot: KeyBarLayoutSnapshot = INITIAL_SNAPSHOT;
let save: KeyBarLayoutSave = INITIAL_SAVE;
let load: KeyBarLayoutLoad = { kind: 'idle' };
let loadToken = 0;
let storeEpoch = 0;
const listeners = new Set<() => void>();

function getSnapshot(): KeyBarLayoutSnapshot {
  return snapshot;
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function publish(layout: KeyBarLayout, status: KeyBarLayoutStatus): void {
  if (layout === snapshot.layout && status === snapshot.status) {
    return;
  }
  snapshot = { layout, status };
  emit();
}

function isCurrentLoad(token: number): boolean {
  return load.kind === 'pending' && load.token === token;
}

function startLoad(): void {
  loadToken += 1;
  const token = loadToken;
  load = { kind: 'pending', token };
  publish(snapshot.layout, 'loading');
  void (async () => {
    try {
      const stored = await loadKeyBarLayout();
      if (!isCurrentLoad(token)) {
        return;
      }
      load = { kind: 'settled' };
      save = { shown: stored, persisted: stored, generation: save.generation };
      publish(stored, 'ready');
    } catch {
      if (!isCurrentLoad(token)) {
        return;
      }
      load = { kind: 'settled' };
      publish(snapshot.layout, 'error');
    }
  })();
}

function subscribe(listener: () => void): () => void {
  const wasEmpty = listeners.size === 0;
  listeners.add(listener);
  if (wasEmpty && load.kind === 'idle') {
    startLoad();
  }
  return () => {
    listeners.delete(listener);
    if (
      listeners.size === 0 &&
      (load.kind === 'pending' || (load.kind === 'settled' && snapshot.status === 'error'))
    ) {
      load = { kind: 'idle' };
    }
  };
}

function editKeyBarLayout(
  change: (shown: KeyBarLayout) => KeyBarLayout,
  write: (next: KeyBarLayout) => Promise<void>,
  fallbackError: () => string
): void {
  const shown = save.shown;
  const next = change(shown);
  if (next === shown) {
    return;
  }
  const epoch = storeEpoch;
  if (load.kind === 'pending') {
    load = { kind: 'settled' };
  }
  const started = startKeyBarLayoutSave(save, next);
  save = started;
  publish(next, 'ready');
  void (async () => {
    try {
      await chainSave(SAVE_KEY, () => write(next));
      if (epoch !== storeEpoch) {
        return;
      }
      save = settleKeyBarLayoutSave(save, started, false);
    } catch (error) {
      if (epoch !== storeEpoch) {
        return;
      }
      const settled = settleKeyBarLayoutSave(save, started, true);
      save = settled;
      if (settled.shown !== snapshot.layout) {
        publish(settled.shown, snapshot.status);
      }
      toast.error(error instanceof Error ? error.message : fallbackError());
    }
  })();
}

function retryKeyBarLayout(): void {
  startLoad();
}

/**
 * The bar's layout for this device, shared by every mounted bar.
 *
 * The bar paints the default order until the stored one arrives, so a terminal
 * opened on a locked database still has its keys. The first mounted bar starts
 * one stored-layout read and later bars share its result; an edit shows at once
 * for every bar and is written behind the previous write, so two quick moves
 * land in the order they were made. A write that fails puts every bar back on
 * the last layout the store confirmed and says why once. A read that fails
 * keeps the default layout on screen and reports `error`, which the editor
 * answers with a Retry and the default order.
 */
export function useKeyBarLayout(): KeyBarLayoutState {
  const { t } = useTranslation();
  const { layout, status } = useSyncExternalStore(subscribe, getSnapshot);
  const fallbackError = useCallback(() => t('common.somethingWentWrong'), [t]);

  const setHidden = useCallback(
    (id: TerminalKeyId, hidden: boolean) => {
      editKeyBarLayout(
        shown => setKeyBarKeyHidden(shown, id, hidden),
        next => saveKeyBarLayout(next),
        fallbackError
      );
    },
    [fallbackError]
  );

  const move = useCallback(
    (id: TerminalKeyId, offset: -1 | 1) => {
      editKeyBarLayout(
        shown => moveKeyBarKey(shown, id, offset),
        next => saveKeyBarLayout(next),
        fallbackError
      );
    },
    [fallbackError]
  );

  const moveTo = useCallback(
    (from: number, to: number) => {
      editKeyBarLayout(
        shown => moveKeyBarKeyTo(shown, from, to),
        next => saveKeyBarLayout(next),
        fallbackError
      );
    },
    [fallbackError]
  );

  const restoreDefault = useCallback(() => {
    editKeyBarLayout(
      () => DEFAULT_KEY_BAR_LAYOUT,
      () => resetKeyBarLayout(),
      fallbackError
    );
  }, [fallbackError]);

  return {
    layout,
    status,
    setHidden,
    move,
    moveTo,
    restoreDefault,
    retry: retryKeyBarLayout,
  };
}

/**
 * Seam for the suite: restore the module store to its initial state and fence
 * any read or write left in flight by the previous case. No product path calls
 * it.
 */
export function __resetKeyBarLayoutForTests(): void {
  storeEpoch += 1;
  loadToken += 1;
  load = { kind: 'idle' };
  save = INITIAL_SAVE;
  snapshot = INITIAL_SNAPSHOT;
  emit();
}
