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

export type KeyBarLayoutState = Readonly<{
  layout: KeyBarLayout;
  status: KeyBarLayoutStatus;
  setHidden: (id: TerminalKeyId, hidden: boolean) => void;
  move: (id: TerminalKeyId, offset: -1 | 1) => void;
  moveTo: (from: number, to: number) => void;
  restoreDefault: () => void;
  retry: () => void;
}>;

// Every mounted key bar reads this one snapshot, so an edit in one terminal
// shows up in the others and the next edit builds on the latest layout instead
// of overwriting it with a stale per-mount copy.
let snapshot: KeyBarLayoutSnapshot = {
  layout: DEFAULT_KEY_BAR_LAYOUT,
  status: 'loading',
};
let saveState: KeyBarLayoutSave = {
  shown: DEFAULT_KEY_BAR_LAYOUT,
  persisted: DEFAULT_KEY_BAR_LAYOUT,
};
let editVersion = 0;
let loadToken = 0;
let loadStarted = false;
const listeners = new Set<() => void>();

function publish(layout: KeyBarLayout, status: KeyBarLayoutStatus): void {
  if (snapshot.layout === layout && snapshot.status === status) {
    return;
  }
  snapshot = { layout, status };
  for (const listener of listeners) {
    listener();
  }
}

function getSnapshot(): KeyBarLayoutSnapshot {
  return snapshot;
}

function startLoad(): void {
  loadStarted = true;
  loadToken += 1;
  const token = loadToken;
  const version = editVersion;
  publish(snapshot.layout, 'loading');
  void (async () => {
    try {
      const stored = await loadKeyBarLayout();
      if (loadToken !== token || editVersion !== version) {
        return;
      }
      saveState = { shown: stored, persisted: stored };
      publish(stored, 'ready');
    } catch {
      if (loadToken === token && editVersion === version) {
        publish(snapshot.layout, 'error');
      }
    }
  })();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!loadStarted || snapshot.status === 'error') {
    startLoad();
  }
  return () => {
    listeners.delete(listener);
  };
}

function applyKeyBarLayout(
  next: KeyBarLayout,
  write: () => Promise<void>,
  onError: (error: unknown) => void
): void {
  if (next === saveState.shown) {
    return;
  }
  editVersion += 1;
  saveState = startKeyBarLayoutSave(saveState, next);
  publish(next, 'ready');
  void (async () => {
    try {
      await chainSave(SAVE_KEY, write);
      saveState = settleKeyBarLayoutSave(saveState, next, false);
    } catch (error) {
      const settled = settleKeyBarLayoutSave(saveState, next, true);
      saveState = settled;
      if (settled.shown !== snapshot.layout) {
        publish(settled.shown, snapshot.status);
      }
      onError(error);
    }
  })();
}

function editKeyBarLayout(
  transform: (shown: KeyBarLayout) => KeyBarLayout,
  onError: (error: unknown) => void
): void {
  const next = transform(saveState.shown);
  applyKeyBarLayout(next, () => saveKeyBarLayout(next), onError);
}

function restoreDefaultKeyBarLayout(onError: (error: unknown) => void): void {
  applyKeyBarLayout(DEFAULT_KEY_BAR_LAYOUT, resetKeyBarLayout, onError);
}

function retryKeyBarLayout(): void {
  startLoad();
}

/**
 * The bar's layout for this device, shared by every mounted terminal.
 *
 * The bar paints the default order until the stored one arrives, so a terminal
 * opened on a locked database still has its keys. Every edit shows at once in
 * all mounted bars and is written behind the previous write, so two quick moves
 * land in the order they were made; a write that fails puts every bar back on
 * the last layout the store confirmed and says why. A read that fails keeps the
 * default layout on screen and reports `error`, which the editor answers with a
 * Retry and the default order.
 */
export function useKeyBarLayout(): KeyBarLayoutState {
  const { t } = useTranslation();
  const { layout, status } = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const showError = useCallback(
    (error: unknown) => {
      toast.error(error instanceof Error ? error.message : t('common.somethingWentWrong'));
    },
    [t]
  );

  const setHidden = useCallback(
    (id: TerminalKeyId, hidden: boolean) => {
      editKeyBarLayout(shown => setKeyBarKeyHidden(shown, id, hidden), showError);
    },
    [showError]
  );

  const move = useCallback(
    (id: TerminalKeyId, offset: -1 | 1) => {
      editKeyBarLayout(shown => moveKeyBarKey(shown, id, offset), showError);
    },
    [showError]
  );

  const moveTo = useCallback(
    (from: number, to: number) => {
      editKeyBarLayout(shown => moveKeyBarKeyTo(shown, from, to), showError);
    },
    [showError]
  );

  const restoreDefault = useCallback(() => {
    restoreDefaultKeyBarLayout(showError);
  }, [showError]);

  const retry = useCallback(() => {
    retryKeyBarLayout();
  }, []);

  return { layout, status, setHidden, move, moveTo, restoreDefault, retry };
}

/** Resets the shared store so a test starts from a fresh, unloaded device. */
export function _resetKeyBarLayoutStoreForTests(): void {
  loadToken += 1;
  editVersion += 1;
  loadStarted = false;
  snapshot = { layout: DEFAULT_KEY_BAR_LAYOUT, status: 'loading' };
  saveState = { shown: DEFAULT_KEY_BAR_LAYOUT, persisted: DEFAULT_KEY_BAR_LAYOUT };
  listeners.clear();
}
