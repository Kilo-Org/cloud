import { useCallback, useEffect, useRef, useState } from 'react';

import {
  clearDraft,
  loadDraft,
  saveDraft,
  sessionChangesReviewDraftKey,
} from '@/lib/persist/drafts';
import { useDraftFlushOnBackground } from '@/lib/persist/use-draft-flush';
import {
  createPersistedSessionChangesReviewDraft,
  EMPTY_SESSION_CHANGES_DRAFT,
  parsePersistedSessionChangesReviewDraft,
  type PersistedSessionChangesReviewDraft,
  type SessionChangesDraft,
  type SessionChangesReviewDraftScope,
  sessionChangesReviewWorkspaceScope,
} from '@/lib/session-changes-review';

type PersistenceSync = {
  readonly status: 'hydrating' | 'settled';
  readonly generation: number;
};

type LoadState = {
  sawStoredValue: boolean;
  parsedDraft: SessionChangesDraft | null;
};

/**
 * Persists the Session Changes review draft in the encrypted draft store so a
 * review in progress survives leaving the screen, backgrounding, and restarting
 * the app. The entity key is scoped to the account, organization, and worktree
 * (or session when there is no worktree).
 *
 * The sync state machine has two states: `hydrating` (the stored draft has not
 * answered yet, so the screen's initial empty draft must never overwrite it)
 * and `settled` (changes are debounced-saved and a final removal clears the
 * stored entry). Every load, scope change, and clear bumps a generation fence,
 * so a stale async load can never publish after unmount, a scope change, or an
 * explicit clear.
 */
export function useSessionChangesDraft({
  draft,
  setDraft,
  userId,
  organizationId,
  worktreeId,
  cloudAgentSessionId,
}: {
  draft: SessionChangesDraft;
  setDraft: (draft: SessionChangesDraft) => void;
  userId: string | undefined;
  organizationId: string | undefined;
  worktreeId: string | null | undefined;
  cloudAgentSessionId: string | null | undefined;
}) {
  const workspaceScope = sessionChangesReviewWorkspaceScope({ worktreeId, cloudAgentSessionId });
  const entityKey =
    userId !== undefined && workspaceScope !== undefined
      ? sessionChangesReviewDraftKey(organizationId, workspaceScope)
      : undefined;
  const persistenceIdentity = `${userId ?? ''}\u0000${entityKey ?? ''}`;

  const [sync, setSync] = useState<PersistenceSync>({ status: 'hydrating', generation: 0 });
  const [restoreNonce, setRestoreNonce] = useState(0);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const lastNonEmptyRef = useRef(false);
  const skipHydratedSaveRef = useRef<SessionChangesDraft | null>(null);
  const setDraftRef = useRef(setDraft);
  setDraftRef.current = setDraft;
  const keyRef = useRef({ userId, entityKey });
  keyRef.current = { userId, entityKey };

  const [previousIdentity, setPreviousIdentity] = useState(persistenceIdentity);
  const identityChanged = previousIdentity !== persistenceIdentity;
  if (identityChanged) {
    setPreviousIdentity(persistenceIdentity);
    generationRef.current += 1;
    setSync({ status: 'hydrating', generation: generationRef.current });
    lastNonEmptyRef.current = false;
    skipHydratedSaveRef.current = null;
    if (draft.comments.length > 0) {
      setDraftRef.current(EMPTY_SESSION_CHANGES_DRAFT);
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    setSync(prev =>
      prev.status === 'hydrating' && prev.generation === generation
        ? prev
        : { status: 'hydrating', generation }
    );
    if (userId === undefined || entityKey === undefined || workspaceScope === undefined) {
      return undefined;
    }
    const scope: SessionChangesReviewDraftScope = { userId, organizationId, workspaceScope };
    const loadedAt = Date.now();
    const loadState: LoadState = { sawStoredValue: false, parsedDraft: null };
    const isValid = (value: unknown): value is PersistedSessionChangesReviewDraft => {
      loadState.sawStoredValue = true;
      loadState.parsedDraft = parsePersistedSessionChangesReviewDraft(value, scope, loadedAt);
      return loadState.parsedDraft !== null;
    };
    void (async () => {
      const stored = await loadDraft(userId, entityKey, isValid);
      if (generationRef.current !== generation || !mountedRef.current) {
        return;
      }
      if (stored === null) {
        if (loadState.sawStoredValue) {
          void clearDraft(userId, entityKey);
        }
        lastNonEmptyRef.current = false;
        skipHydratedSaveRef.current = null;
        setSync({ status: 'settled', generation });
        return;
      }
      const restored = loadState.parsedDraft ?? { comments: stored.comments };
      lastNonEmptyRef.current = restored.comments.length > 0;
      skipHydratedSaveRef.current = restored;
      setDraftRef.current(restored);
      setRestoreNonce(current => current + 1);
      setSync({ status: 'settled', generation });
    })();
    return () => {
      generationRef.current += 1;
    };
  }, [userId, entityKey, organizationId, workspaceScope]);

  const hydrated = !identityChanged && sync.status === 'settled';

  useEffect(() => {
    if (!hydrated || userId === undefined || entityKey === undefined) {
      return;
    }
    if (draft.comments.length === 0) {
      if (lastNonEmptyRef.current) {
        lastNonEmptyRef.current = false;
        void clearDraft(userId, entityKey);
      }
      return;
    }
    lastNonEmptyRef.current = true;
    if (skipHydratedSaveRef.current === draft) {
      skipHydratedSaveRef.current = null;
      return;
    }
    saveDraft(userId, entityKey, createPersistedSessionChangesReviewDraft(draft, Date.now()));
  }, [hydrated, draft, userId, entityKey]);

  useDraftFlushOnBackground(userId, entityKey, true);

  const clearPersistedDraft = useCallback(() => {
    generationRef.current += 1;
    lastNonEmptyRef.current = false;
    skipHydratedSaveRef.current = null;
    setSync(prev =>
      prev.status === 'settled' ? prev : { status: 'settled', generation: generationRef.current }
    );
    const current = keyRef.current;
    if (current.userId !== undefined && current.entityKey !== undefined) {
      void clearDraft(current.userId, current.entityKey);
    }
  }, []);

  return { hydrated, restoreNonce, clearPersistedDraft };
}
