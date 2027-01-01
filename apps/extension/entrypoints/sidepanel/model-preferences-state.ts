import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { favoriteToggleAction } from '@kilocode/app-shared/model-variants';
import type {
  FavoriteToggleAction,
  ModelFavoriteOption,
} from '@kilocode/app-shared/model-variants';
import type {
  ModelPreferencesErrorKind,
  ModelPreferencesLastSelected,
} from '@/src/shared/model-preferences-client';

export type ModelPreferencesStatus = 'loading' | 'ready' | 'retryable' | 'terminal';

export interface ModelPreferencesCache {
  readonly favorites: readonly string[];
  readonly lastSelected?: ModelPreferencesLastSelected | null | undefined;
}

export type TerminalLatchEvent =
  | { readonly type: 'key-changed' }
  | { readonly type: 'mutation-error'; readonly classification: ModelPreferencesErrorKind }
  | { readonly type: 'query-error'; readonly classification: ModelPreferencesErrorKind }
  | { readonly type: 'query-success' };

export const emptyFavoriteIds: ReadonlySet<string> = new Set();

export const applyFavoriteToggleAction = (
  favorites: readonly string[],
  action: FavoriteToggleAction
): string[] => {
  if (action.type === 'add') {
    return favorites.includes(action.model) ? [...favorites] : [...favorites, action.model];
  }
  return favorites.filter(id => !action.models.includes(id));
};

export const applyFavoriteToggle = (favorites: readonly string[], modelId: string): string[] =>
  applyFavoriteToggleAction(favorites, favoriteToggleAction({ id: modelId }, favorites));

export const reduceTerminalLatch = (latched: boolean, event: TerminalLatchEvent): boolean => {
  switch (event.type) {
    case 'key-changed':
    case 'query-success': {
      return false;
    }
    case 'mutation-error':
    case 'query-error': {
      return event.classification === 'terminal' ? true : latched;
    }
  }
};

export const reduceToggleError = (_current: boolean, event: 'failure' | 'success'): boolean =>
  event === 'failure';

export const deriveModelPreferencesStatus = ({
  isError,
  isPending,
  queryErrorClassification,
  terminalLatched,
}: {
  readonly isError: boolean;
  readonly isPending: boolean;
  readonly queryErrorClassification: ModelPreferencesErrorKind | null;
  readonly terminalLatched: boolean;
}): ModelPreferencesStatus => {
  if (terminalLatched) {
    return 'terminal';
  }

  if (isPending) {
    return 'loading';
  }

  if (isError) {
    return queryErrorClassification === 'terminal' ? 'terminal' : 'retryable';
  }

  return 'ready';
};

/** True when a toggle completion may write latch / toggle-error UI state. */
export const isFavoriteToggleCompletionCurrent = (
  enqueuedKeyFingerprint: string,
  activeKeyFingerprint: string
): boolean => enqueuedKeyFingerprint === activeKeyFingerprint;

export interface FavoriteToggleUiState {
  readonly terminalLatched: boolean;
  readonly toggleError: boolean;
}

export type FavoriteToggleCompletionOutcome =
  | { readonly ok: true }
  | {
      readonly classification: ModelPreferencesErrorKind;
      readonly ok: false;
    };

/**
 * Apply latch / toggle-error updates only when the enqueued key is still active.
 * Optimistic cache work is separate and always targets the enqueued query key.
 */
export const applyFavoriteToggleCompletionUi = ({
  activeKeyFingerprint,
  enqueuedKeyFingerprint,
  outcome,
  ui,
}: {
  readonly activeKeyFingerprint: string;
  readonly enqueuedKeyFingerprint: string;
  readonly outcome: FavoriteToggleCompletionOutcome;
  readonly ui: FavoriteToggleUiState;
}): FavoriteToggleUiState & { readonly applied: boolean } => {
  if (!isFavoriteToggleCompletionCurrent(enqueuedKeyFingerprint, activeKeyFingerprint)) {
    return { ...ui, applied: false };
  }

  if (outcome.ok) {
    return {
      applied: true,
      terminalLatched: ui.terminalLatched,
      toggleError: reduceToggleError(ui.toggleError, 'success'),
    };
  }

  const terminalLatched = reduceTerminalLatch(ui.terminalLatched, {
    classification: outcome.classification,
    type: 'mutation-error',
  });
  const toggleError =
    outcome.classification === 'retryable'
      ? reduceToggleError(ui.toggleError, 'failure')
      : ui.toggleError;

  return { applied: true, terminalLatched, toggleError };
};

export const runOptimisticFavoriteToggle = async ({
  model,
  mutate,
  queryClient,
  queryKey,
}: {
  readonly model: ModelFavoriteOption;
  readonly mutate: (action: FavoriteToggleAction) => Promise<void>;
  readonly queryClient: Pick<
    QueryClient,
    'cancelQueries' | 'getQueryData' | 'invalidateQueries' | 'setQueryData'
  >;
  readonly queryKey: QueryKey;
}): Promise<{ readonly ok: true } | { readonly error: unknown; readonly ok: false }> => {
  await queryClient.cancelQueries({ queryKey });
  const previous = queryClient.getQueryData<ModelPreferencesCache>(queryKey);
  const snapshot = previous?.favorites ?? [];
  const action = favoriteToggleAction(model, snapshot);
  queryClient.setQueryData<ModelPreferencesCache>(queryKey, {
    ...previous,
    favorites: applyFavoriteToggleAction(snapshot, action),
  });

  try {
    await mutate(action);
    return { ok: true };
  } catch (error) {
    queryClient.setQueryData<ModelPreferencesCache>(
      queryKey,
      previous ?? { favorites: [...snapshot] }
    );
    return { error, ok: false };
  } finally {
    /* Reconcile outside the serial chain (app parity): awaiting the refetch
       would delay the next queued toggle by the refetch's retry/backoff. */
    void queryClient.invalidateQueries({ queryKey });
  }
};
