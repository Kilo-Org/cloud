// The Session Changes review draft's durable owner: hydrates the stored draft
// for the session's account/organization/worktree scope, saves local edits
// through the debounced draft store, and clears the entry on an explicit
// empty draft (send, discard, or removing the last comment).

import { useCallback, useEffect, useRef, useState } from 'react';

import {
  clearDraft,
  loadDraft,
  saveDraft,
  sessionChangesReviewDraftKey,
} from '@/lib/persist/drafts';
import { useDraftFlushOnBackground } from '@/lib/persist/use-draft-flush';
import {
  EMPTY_SESSION_CHANGES_DRAFT,
  type SessionChangesDraft,
  sessionChangesWorkspaceScope,
} from '@/lib/session-changes-review';
import {
  createPersistedSessionChangesReviewDraft,
  isVersionedSessionChangesReviewDraftEnvelope,
  restoreSessionChangesReviewDraft,
} from '@/lib/session-changes-review-draft';

/** The in-progress review draft and the setter the screen writes through. */
type SessionChangesReviewDraftController = {
  draft: SessionChangesDraft;
  setDraft: (draft: SessionChangesDraft) => void;
};

/**
 * Owns one session's review draft. The entity key binds the draft to the
 * account (storage scope), organization or personal scope, and the worktree or
 * session workspace; an identity/scope change resets the visible draft
 * synchronously and fences any load that belonged to the previous scope.
 * A local edit or clear supersedes an in-flight load, so older stored comments
 * never overwrite newer local work or resurrect a cleared review. The debounced
 * write is flushed on app background and unmount, and an empty draft clears the
 * stored entry immediately.
 */
export function useSessionChangesReviewDraft({
  userId,
  organizationId,
  cloudAgentSessionId,
  worktreeId,
}: {
  userId: string | undefined;
  organizationId: string | undefined;
  cloudAgentSessionId: string | null;
  worktreeId: string | null | undefined;
}): SessionChangesReviewDraftController {
  const workspaceScope =
    cloudAgentSessionId === null
      ? null
      : sessionChangesWorkspaceScope({ cloudAgentSessionId, worktreeId });
  const entityKey =
    userId === undefined || workspaceScope === null
      ? null
      : sessionChangesReviewDraftKey(organizationId, workspaceScope);
  const identity = `${userId ?? ''}\u0000${entityKey ?? ''}`;
  const [state, setState] = useState<{ identity: string; draft: SessionChangesDraft }>({
    identity,
    draft: EMPTY_SESSION_CHANGES_DRAFT,
  });
  const [previousIdentity, setPreviousIdentity] = useState(identity);
  const generationRef = useRef(0);
  const localWriteRef = useRef(false);

  const identityChanged = previousIdentity !== identity;
  if (identityChanged) {
    setPreviousIdentity(identity);
    setState({ identity, draft: EMPTY_SESSION_CHANGES_DRAFT });
    // A changed account, organization or workspace must not publish the old
    // scope's draft and must not accept a load that started for it.
    generationRef.current += 1;
    localWriteRef.current = false;
  }

  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    if (userId === undefined || workspaceScope === null || entityKey === null) {
      return undefined;
    }
    const expectedScope = { userId, organizationId, workspaceScope };
    void (async () => {
      const stored = await loadDraft(
        userId,
        entityKey,
        isVersionedSessionChangesReviewDraftEnvelope
      );
      if (generationRef.current !== generation || localWriteRef.current || stored === null) {
        return;
      }
      const restored = restoreSessionChangesReviewDraft(stored, expectedScope);
      if (restored.status === 'restore') {
        setState({ identity, draft: restored.draft });
      } else if (restored.status === 'discard') {
        void clearDraft(userId, entityKey);
      }
    })();
    return () => {
      generationRef.current += 1;
    };
  }, [entityKey, identity, organizationId, userId, workspaceScope]);

  useDraftFlushOnBackground(userId, entityKey ?? undefined, true);

  const setDraft = useCallback(
    (nextDraft: SessionChangesDraft) => {
      localWriteRef.current = true;
      // A local move supersedes any load still in flight for this scope.
      generationRef.current += 1;
      setState({ identity, draft: nextDraft });
      if (userId === undefined || workspaceScope === null || entityKey === null) {
        return;
      }
      if (nextDraft.comments.length === 0) {
        void clearDraft(userId, entityKey);
        return;
      }
      saveDraft(
        userId,
        entityKey,
        createPersistedSessionChangesReviewDraft(
          nextDraft,
          { userId, organizationId, workspaceScope },
          Date.now()
        )
      );
    },
    [entityKey, identity, organizationId, userId, workspaceScope]
  );

  return {
    draft: identityChanged ? EMPTY_SESSION_CHANGES_DRAFT : state.draft,
    setDraft,
  };
}
