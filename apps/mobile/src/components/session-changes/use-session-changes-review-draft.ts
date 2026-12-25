// The Session Changes review draft's durable owner: hydrates the stored draft
// for the session's account/organization/worktree/source-session scope, saves
// local edits through the debounced draft store, and clears the entry on an
// explicit empty draft (send, discard, or removing the last comment).

import { useCallback, useEffect, useRef, useState } from 'react';

import {
  clearDraft,
  flushDraft,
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
  SESSION_CHANGES_REVIEW_DRAFT_MAX_BYTES,
} from '@/lib/session-changes-review-draft';

/** The in-progress review draft and the setter the screen writes through. */
type SessionChangesReviewDraftController = {
  draft: SessionChangesDraft;
  /**
   * Applies a draft edit. Resolves false only when an empty draft could not be
   * removed from storage, leaving the previous draft in place for a retry.
   */
  setDraft: (draft: SessionChangesDraft) => Promise<boolean>;
};

/**
 * Owns one session's review draft. The entity key binds the draft to the
 * account (storage scope), organization or personal scope, the worktree or
 * session workspace, and the source Cloud Agent session; an identity/scope
 * change resets the visible draft synchronously and fences any load that
 * belonged to the previous scope. A local edit or clear supersedes an in-flight
 * load, so older stored comments never overwrite newer local work or resurrect
 * a cleared review. The debounced write is flushed on app background and
 * unmount, and an empty draft clears the stored entry before the UI treats the
 * review as cleared.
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
    userId === undefined || workspaceScope === null || cloudAgentSessionId === null
      ? null
      : sessionChangesReviewDraftKey(organizationId, workspaceScope, cloudAgentSessionId);
  const identity = `${userId ?? ''}\u0000${entityKey ?? ''}`;
  const [state, setState] = useState<{ identity: string; draft: SessionChangesDraft }>({
    identity,
    draft: EMPTY_SESSION_CHANGES_DRAFT,
  });
  const [previousIdentity, setPreviousIdentity] = useState(identity);
  const generationRef = useRef(0);
  const localWriteRef = useRef(false);
  const draftRef = useRef<SessionChangesDraft>(EMPTY_SESSION_CHANGES_DRAFT);
  const identityRef = useRef(identity);

  const identityChanged = previousIdentity !== identity;
  if (identityChanged) {
    setPreviousIdentity(identity);
    setState({ identity, draft: EMPTY_SESSION_CHANGES_DRAFT });
    // A changed account, organization, workspace or source session must not
    // publish the old scope's draft and must not accept a load that started
    // for it.
    generationRef.current += 1;
    localWriteRef.current = false;
    draftRef.current = EMPTY_SESSION_CHANGES_DRAFT;
  }
  identityRef.current = identity;

  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    if (
      userId === undefined ||
      workspaceScope === null ||
      entityKey === null ||
      cloudAgentSessionId === null
    ) {
      return undefined;
    }
    const expectedScope = {
      userId,
      organizationId,
      workspaceScope,
      sourceCloudAgentSessionId: cloudAgentSessionId,
    };
    void (async () => {
      const stored = await loadDraft(
        userId,
        entityKey,
        isVersionedSessionChangesReviewDraftEnvelope,
        { maxBytes: SESSION_CHANGES_REVIEW_DRAFT_MAX_BYTES }
      );
      if (generationRef.current !== generation || localWriteRef.current || stored === null) {
        return;
      }
      const restored = restoreSessionChangesReviewDraft(stored, expectedScope);
      if (restored.status === 'restore') {
        draftRef.current = restored.draft;
        setState({ identity, draft: restored.draft });
      } else if (restored.status === 'discard') {
        void clearDraft(userId, entityKey);
      }
    })();
    return () => {
      generationRef.current += 1;
    };
  }, [cloudAgentSessionId, entityKey, identity, organizationId, userId, workspaceScope]);

  useDraftFlushOnBackground(userId, entityKey ?? undefined, true);

  const setDraft = useCallback(
    async (nextDraft: SessionChangesDraft): Promise<boolean> => {
      localWriteRef.current = true;
      // A local move supersedes any load still in flight for this scope.
      const generation = generationRef.current + 1;
      generationRef.current = generation;
      if (
        userId === undefined ||
        workspaceScope === null ||
        entityKey === null ||
        cloudAgentSessionId === null
      ) {
        draftRef.current = nextDraft;
        setState({ identity, draft: nextDraft });
        return true;
      }
      const scope = {
        userId,
        organizationId,
        workspaceScope,
        sourceCloudAgentSessionId: cloudAgentSessionId,
      };
      if (nextDraft.comments.length === 0) {
        const cleared = await clearDraft(userId, entityKey);
        if (!cleared) {
          // Keep the visible draft and re-schedule its latest value; clearing
          // cancelled the pending write, so the failure must not also lose it.
          if (generationRef.current === generation && identityRef.current === identity) {
            const currentDraft = draftRef.current;
            if (currentDraft.comments.length > 0) {
              saveDraft(
                userId,
                entityKey,
                createPersistedSessionChangesReviewDraft(currentDraft, scope, Date.now()),
                { maxBytes: SESSION_CHANGES_REVIEW_DRAFT_MAX_BYTES }
              );
            }
          }
          return false;
        }
        if (generationRef.current === generation && identityRef.current === identity) {
          draftRef.current = nextDraft;
          setState({ identity, draft: nextDraft });
        }
        return true;
      }
      draftRef.current = nextDraft;
      setState({ identity, draft: nextDraft });
      saveDraft(
        userId,
        entityKey,
        createPersistedSessionChangesReviewDraft(nextDraft, scope, Date.now()),
        { maxBytes: SESSION_CHANGES_REVIEW_DRAFT_MAX_BYTES }
      );
      // A send retry reuses this message id, so the identity must be durable
      // before the request can reach the worker.
      if (nextDraft.pendingSend !== undefined) {
        await flushDraft(userId, entityKey);
      }
      return true;
    },
    [cloudAgentSessionId, entityKey, identity, organizationId, userId, workspaceScope]
  );

  return {
    draft: identityChanged ? EMPTY_SESSION_CHANGES_DRAFT : state.draft,
    setDraft,
  };
}
