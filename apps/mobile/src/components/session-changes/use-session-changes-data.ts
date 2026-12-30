// The session's change capture and its refresh: the session, its Cloud Agent
// session, the saved worktree snapshot, and — for a session with no Cloud Agent
// — the read-only session diff. Kept out of the screen so the screen file stays
// a render tree.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useAuth } from '@/lib/auth/auth-context';
import { parseCloudAgentSessionId, parseOrganizationScope } from '@/lib/cloud-agent-scope';
import { personalSessionDiffQuery } from '@/lib/session-ingest-diff';
import { SessionDiffReauthorizationRequiredError } from '@/lib/session-ingest-diff-errors';
import { sessionDiffFileToPrReviewFile } from '@/lib/session-changes';
import { type SessionChangesSnapshot } from '@/lib/session-changes-review';
import { trpcClient, useTRPC } from '@/lib/trpc';

/** A refresh that could not read the capture. The revision names what the attempt described. */
type RefreshFailure = {
  readonly kind: 'refresh-failed';
  readonly message: string;
  readonly atRevision: number | null;
};

export function useSessionChangesData(
  sessionId: string,
  initialScope?: {
    readonly initialCloudAgentSessionId?: string | null;
    readonly initialOrganizationId?: string;
    readonly initialReadOnly?: boolean;
  }
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { utsUserId, signInWithUts } = useAuth();
  const personalDiffAvailable = utsUserId !== undefined;

  const initialCloudAgentSessionId = parseCloudAgentSessionId(
    initialScope?.initialCloudAgentSessionId
  );
  const initialOrganizationId = parseOrganizationScope(initialScope?.initialOrganizationId);

  const sessionQuery = useQuery(
    trpc.cliSessionsV2.getWithRuntimeState.queryOptions({ session_id: sessionId })
  );
  // Route params let the worktree capture start beside the metadata read. Once
  // the session read settles, its scope is authoritative over the route.
  const cloudAgentSessionId = sessionQuery.isSuccess
    ? parseCloudAgentSessionId(sessionQuery.data.cloud_agent_session_id)
    : initialCloudAgentSessionId;
  const organizationId = sessionQuery.isSuccess
    ? parseOrganizationScope(sessionQuery.data.organization_id)
    : initialOrganizationId;
  const readOnly = sessionQuery.isSuccess && cloudAgentSessionId === null;
  // The route may already know a session has no Cloud Agent (the context sheet
  // sends that hint). While metadata is still pending, the hint lets the
  // session diff start beside the metadata read; once metadata settles, it is
  // authoritative and the hint is ignored.
  const diffEnabled =
    readOnly ||
    (sessionQuery.isPending &&
      initialScope?.initialReadOnly === true &&
      initialCloudAgentSessionId === null);
  const cloudSessionQuery = sessionQuery;
  const cloudSession = sessionQuery.data?.runtimeState ?? undefined;

  const changesKey = [
    'session-changes',
    'worktree-changes',
    cloudAgentSessionId,
    organizationId ?? null,
  ] as const;
  const changesQuery = useQuery({
    queryKey: changesKey,
    queryFn: () => {
      if (cloudAgentSessionId === null) {
        throw new Error('No Cloud Agent session');
      }
      return organizationId
        ? trpcClient.organizations.cloudAgentNext.getWorktreeChanges.query({
            cloudAgentSessionId,
            organizationId,
          })
        : trpcClient.cloudAgentNext.getWorktreeChanges.query({ cloudAgentSessionId });
    },
    enabled: cloudAgentSessionId !== null,
  });
  const snapshot = changesQuery.data?.snapshot ?? null;

  // A signed-in app holds `session-ingest:sessions.diff`, so the read-only change view reads
  // Session Ingest directly. A session with a Cloud Agent keeps its worktree capture, and a
  // build without a UTS identity keeps the Web procedure it has always called.
  const directDiffOptions = useMemo(
    () => personalSessionDiffQuery(utsUserId, sessionId),
    [utsUserId, sessionId]
  );
  const webDiffOptions = useMemo(
    () => trpc.cliSessionsV2.getSessionDiff.queryOptions({ session_id: sessionId }),
    [trpc, sessionId]
  );
  const directDiffQuery = useQuery({
    ...directDiffOptions,
    enabled: diffEnabled && personalDiffAvailable,
  });
  const webDiffQuery = useQuery({
    ...webDiffOptions,
    enabled: diffEnabled && !personalDiffAvailable,
  });
  const legacyDiffQuery = personalDiffAvailable ? directDiffQuery : webDiffQuery;
  const legacyDiffQueryKey = personalDiffAvailable
    ? directDiffOptions.queryKey
    : webDiffOptions.queryKey;

  // Turning `enabled` off stops future retries but does not abandon a request
  // already in flight. When settled metadata contradicts the route's read-only
  // hint, cancel the speculative diff so it stops, including its retry loop.
  const wasDiffEnabled = useRef(diffEnabled);
  useEffect(() => {
    const previouslyEnabled = wasDiffEnabled.current;
    wasDiffEnabled.current = diffEnabled;
    if (previouslyEnabled && !diffEnabled) {
      void queryClient.cancelQueries({ queryKey: legacyDiffQueryKey });
    }
  }, [diffEnabled, legacyDiffQueryKey, queryClient]);

  const refreshMutation = useMutation({
    mutationFn: () => {
      if (cloudAgentSessionId === null) {
        throw new Error('No Cloud Agent session');
      }
      return organizationId
        ? trpcClient.organizations.cloudAgentNext.refreshWorktreeChanges.mutate({
            cloudAgentSessionId,
            organizationId,
          })
        : trpcClient.cloudAgentNext.refreshWorktreeChanges.mutate({ cloudAgentSessionId });
    },
    // A `getWorktreeChanges` fetch already in flight resolves after this write
    // and would replace the fresher snapshot with the older one, so the refresh
    // cancels it and then keeps the higher revision.
    onMutate: () => queryClient.cancelQueries({ queryKey: changesKey }),
    onSuccess: result => {
      if (result.snapshot) {
        const current = queryClient.getQueryData<{ snapshot: SessionChangesSnapshot | null }>(
          changesKey
        );
        if (result.snapshot.revision >= (current?.snapshot?.revision ?? 0)) {
          queryClient.setQueryData(changesKey, { snapshot: result.snapshot });
        }
      }
    },
  });

  const { feedback, failure, begin, clearWhere } = useSurfaceFeedback<RefreshFailure>();
  const refresh = useCallback(() => {
    if (cloudAgentSessionId === null) {
      return;
    }
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    // The attempt's baseline is the revision it worked against: a response that
    // installs a fresher saved snapshot describes a capture the reader now has.
    const atRevision = snapshot?.revision ?? null;
    void (async () => {
      try {
        const result = await refreshMutation.mutateAsync();
        if (result.status === 'refreshed') {
          attempt.succeed();
          return;
        }
        attempt.fail({ kind: 'refresh-failed', message: t('common.couldNotRefresh'), atRevision });
      } catch {
        attempt.fail({ kind: 'refresh-failed', message: t('common.couldNotRefresh'), atRevision });
      }
    })();
  }, [begin, cloudAgentSessionId, refreshMutation, snapshot?.revision, t]);

  // A capture newer than the one a failed attempt described makes the banner
  // false. It also runs when a failure is published, so a snapshot installed by
  // the same response (or one that arrived while the attempt was pending)
  // retires it without waiting for another capture.
  useEffect(() => {
    if (failure === null) {
      return;
    }
    clearWhere(f => (snapshot?.revision ?? 0) > (f.atRevision ?? 0));
  }, [clearWhere, failure, snapshot?.revision]);

  const legacyFiles = useMemo(
    () =>
      readOnly && legacyDiffQuery.data?.kind === 'files'
        ? legacyDiffQuery.data.files.map(sessionDiffFileToPrReviewFile)
        : null,
    [legacyDiffQuery.data, readOnly]
  );
  // A restored grant may predate the diff scope. Retrying the read cannot mint it, so the
  // screen offers a new authorization instead of a retry that would loop forever.
  const legacyReauthorizationRequired =
    readOnly && legacyDiffQuery.error instanceof SessionDiffReauthorizationRequiredError;
  const [reauthorizing, setReauthorizing] = useState(false);
  const [reauthorizeError, setReauthorizeError] = useState<string | null>(null);
  const reauthorize = useCallback(async () => {
    if (reauthorizing) {
      return;
    }
    setReauthorizing(true);
    setReauthorizeError(null);
    try {
      await signInWithUts(new AbortController().signal);
    } catch {
      setReauthorizeError(t('login.couldNotCompleteSignIn'));
    } finally {
      setReauthorizing(false);
    }
  }, [reauthorizing, signInWithUts, t]);

  return {
    sessionQuery,
    personalDiffAvailable,
    cloudAgentSessionId,
    organizationId,
    readOnly,
    cloudSessionQuery,
    cloudSession,
    changesQuery,
    changesKey,
    snapshot,
    legacyDiffQuery,
    legacyFiles,
    legacyReauthorizationRequired,
    reauthorizing,
    reauthorizeError,
    reauthorize,
    feedback,
    failure,
    refresh,
  };
}
