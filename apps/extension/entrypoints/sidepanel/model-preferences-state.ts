import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type {
  ModelPreferencesErrorKind,
  ModelPreferencesLastSelected,
} from '@/src/shared/model-preferences-client';
import {
  getModelPreferencesQueryKey,
  MODEL_PREFERENCES_QUERY_ROOT,
} from '@/src/shared/side-panel-query-options';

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

export const applyFavoriteToggle = (favorites: readonly string[], modelId: string): string[] =>
  favorites.includes(modelId) ? favorites.filter(id => id !== modelId) : [...favorites, modelId];

/** Update the cached last-selection without materializing an unfetched cache entry. */
export const updateModelPreferencesLastSelected = (
  previous: ModelPreferencesCache | undefined,
  lastSelected: ModelPreferencesLastSelected
): ModelPreferencesCache | undefined =>
  previous === undefined ? undefined : { ...previous, lastSelected };

const queryKeysEqual = (left: readonly unknown[], right: readonly unknown[]): boolean =>
  left.length === right.length && left.every((part, index) => part === right[index]);

/**
 * Reflect a user-global last-selection in the active organization's cache entry
 * in place, and mark every sibling entry stale so its next observation reconciles
 * with the server without eagerly refetching it.
 */
export const applyLastSelectedToModelPreferencesCache = ({
  lastSelected,
  organizationId,
  queryClient,
  token,
}: {
  readonly lastSelected: ModelPreferencesLastSelected;
  readonly organizationId: string | undefined;
  readonly queryClient: Pick<QueryClient, 'invalidateQueries' | 'setQueryData'>;
  readonly token: string;
}): void => {
  const preferencesQueryKey = getModelPreferencesQueryKey({ organizationId, token });
  queryClient.setQueryData<ModelPreferencesCache>(preferencesQueryKey, previous =>
    updateModelPreferencesLastSelected(previous, lastSelected)
  );
  void queryClient.invalidateQueries({
    predicate: query =>
      query.queryKey[0] === MODEL_PREFERENCES_QUERY_ROOT[0] &&
      query.queryKey[1] === MODEL_PREFERENCES_QUERY_ROOT[1] &&
      !queryKeysEqual(query.queryKey, preferencesQueryKey),
    refetchType: 'none',
  });
};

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
  modelId,
  mutate,
  queryClient,
  queryKey,
}: {
  readonly modelId: string;
  readonly mutate: () => Promise<void>;
  readonly queryClient: Pick<QueryClient, 'cancelQueries' | 'getQueryData' | 'setQueryData'>;
  readonly queryKey: QueryKey;
}): Promise<{ readonly ok: true } | { readonly error: unknown; readonly ok: false }> => {
  await queryClient.cancelQueries({ queryKey });
  const previous = queryClient.getQueryData<ModelPreferencesCache>(queryKey);
  const snapshot = previous?.favorites ?? [];
  queryClient.setQueryData<ModelPreferencesCache>(queryKey, {
    ...previous,
    favorites: applyFavoriteToggle(snapshot, modelId),
  });

  try {
    await mutate();
    return { ok: true };
  } catch (error) {
    queryClient.setQueryData<ModelPreferencesCache>(
      queryKey,
      previous ?? { favorites: [...snapshot] }
    );
    return { error, ok: false };
  }
};
