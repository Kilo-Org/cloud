/* eslint-disable max-lines -- Share gate owns commit, destination admission, and CLI-spawn orchestration in one formSheet body. */
import { useQuery } from '@tanstack/react-query';
import { selectionHaptic } from '@/lib/haptics';
import { useRouter } from 'expo-router';
import { GitPullRequest, Plus } from '@/components/ui/icons';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, View } from 'react-native';
import { toast } from 'sonner-native';

import {
  getAgentSessionPath,
  getSpawnedAgentSessionPath,
} from '@/components/agents/session-detail-routes';
import { expandPlatformFilter } from '@/components/agents/session-list-helpers';
import { getNewAgentSessionPath } from '@/components/agents/session-list-routes';
import { SheetHeader } from '@/components/sheet-header';
import { ConfigureRow } from '@/components/ui/configure-row';
import { RowGroup } from '@/components/ui/row-group';
import { useAgentSessionsSelector } from '@/lib/hooks/use-agent-sessions';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { useRemoteInstanceSpawn } from '@/lib/hooks/use-remote-instance-spawn';
import { useOrganization } from '@/lib/organization-context';
import { useHoistedOperationKey } from '@/lib/operation-key';
import { providerPrRoutePath } from '@/lib/pr-review/provider-pr-ref';
import { announceTrialRefusal } from '@/lib/refusal-toast';
import { resolveRemoteSubmitOutcome } from '@/lib/remote-submit-outcome';
import { resolveRemoteStartPlan } from '@/lib/remote-spawn-admission';
import { appendShareParams, setPendingShareNavigation } from '@/lib/share-navigation';
import {
  clearPendingShareIdDraft,
  clearSharePayload,
  getShareAccountScopeRevision,
  peekSharePayload,
  type ShareId,
  subscribeAccountStagedShareClear,
} from '@/lib/share-payload';
import { useTRPC } from '@/lib/trpc';
import { useBillingAction, useCanManageBilling } from '@/lib/trial-refusal';

import {
  resolveShareDestinationAdmission,
  resolveShareHasFiles,
  type ShareDestinationAdmission,
} from './share-cli-admission';
import {
  selectShareCliSpawnRows,
  type ShareCliSpawnRow,
  shouldCommitShareSpawnReady,
  shouldFetchShareCliInstances,
} from './share-cli-spawn';
import { selectShareDestinations, type ShareDestinationRow } from './share-destinations';
import { ShareDestinationList } from './share-destination-list';
import { isShareCommitEnabled, selectShareGateState } from './share-gate-state';
import { resolveShareNewSessionOrganization } from './share-new-session-org';
import { SharePayloadPreview } from './share-payload-preview';
import { type SharePayloadValidation, validateSharePayload } from './share-payload-validation';
import { selectShareReviewPr, selectShareReviewPrSubtitle } from './share-review-pr';

type ShareGateSheetProps = {
  shareId: string | undefined;
};

export function ShareGateSheet({ shareId }: Readonly<ShareGateSheetProps>) {
  const router = useRouter();
  const trpc = useTRPC();
  const { t } = useTranslation();
  const { organizationId, isLoaded: orgLoaded } = useOrganization();
  // The account's memberships: the gate commits a new session only into an
  // organization this list holds (see `resolveShareNewSessionOrganization`).
  const {
    data: memberships,
    isFetched: membershipsFetched,
    isFetching: membershipsFetching,
    isError: membershipsFailed,
    isRefetchError: membershipsRefetchFailed,
  } = useOrganizationsList();
  // Org-scoped stored page (cloud-agent + cli) narrowed to live sessions:
  // a session that is not live cannot receive the share, so it is never
  // offered. The active list supplies the liveness filter and the
  // attachments capability — never a row source.
  const sessions = useAgentSessionsSelector({
    createdOnPlatform: expandPlatformFilter(['cloud-agent', 'cli']),
    organizationId,
    enabled: orgLoaded,
  });

  const { spawn } = useRemoteInstanceSpawn();
  // The reader's part in a trial refusal: the sentence follows the role, and
  // the billing step exists only for a role the server would let change the
  // plan. The plan's refusal is the only one that offers it.
  const canManageBilling = useCanManageBilling(organizationId);
  const billingAction = useBillingAction(organizationId);
  const [spawningConnectionId, setSpawningConnectionId] = useState<string | null>(null);
  // P1-A-08b: one `operationKey` per share-spawn intent (share + instance), so
  // a retryable failure keeps the key and the relay dedupes the retry.
  const { getKey, rotateKey } = useHoistedOperationKey();
  // Per-attempt token so a stale spawn's finally cannot clear a newer lock
  // (share replace mid-flight, or same-connection re-tap after replace).
  const spawnAttemptRef = useRef(0);
  const isSpawning = spawningConnectionId !== null;

  // Committed id survives param replace + dismiss animation; only that id
  // is exempt from clear on param change / unmount.
  const committedShareIdRef = useRef<ShareId | null>(null);
  // Track the shareId this instance owns so unmount clears only that id.
  const ownedShareIdRef = useRef(shareId);
  const previousShareIdRef = useRef(shareId);
  ownedShareIdRef.current = shareId;

  // When S1 replaces an open gate with a newer shareId, clear the older id
  // only if it was not committed. A committed previous id must survive the
  // dismiss animation while a newer shareId is focused. Also drop the spawn
  // lock so a stale in-flight spawn cannot leave the new gate's commit
  // affordances disabled until it settles.
  useEffect(() => {
    const previous = previousShareIdRef.current;
    if (previous && previous !== shareId) {
      if (previous !== committedShareIdRef.current) {
        clearSharePayload(previous);
      }
      setSpawningConnectionId(null);
    }
    previousShareIdRef.current = shareId;
  }, [shareId]);

  const accountScopeRevision = useSyncExternalStore(
    subscribeAccountStagedShareClear,
    getShareAccountScopeRevision,
    getShareAccountScopeRevision
  );
  // The account boundary drops staged shares in the module store without
  // changing `shareId`; the scope revision invalidates this memo so the gate
  // re-reads the store and leaves the preview when its share was dropped.
  const payload = useMemo(
    () => (shareId ? peekSharePayload(shareId) : null),
    // eslint-disable-next-line react/exhaustive-deps -- the account scope revision is a real input: `peekSharePayload` reads the module store, so the staged share must re-derive when the account boundary drops it.
    [shareId, accountScopeRevision]
  );

  const [validation, setValidation] = useState<SharePayloadValidation | null>(null);

  useEffect(() => {
    let cancelled = false;
    setValidation(null);

    async function run(): Promise<void> {
      if (!payload) {
        return;
      }
      const result = await validateSharePayload(payload);
      if (!cancelled) {
        setValidation(result);
      }
    }

    void run();

    return () => {
      cancelled = true;
    };
  }, [payload, shareId]);

  const destinations = useMemo(
    () => selectShareDestinations(sessions.storedSessions, sessions.activeSessionIds),
    [sessions.storedSessions, sessions.activeSessionIds]
  );

  const capabilitiesBySessionId = useMemo(() => {
    const map = new Map<string, (typeof sessions.activeSessions)[number]['capabilities']>();
    for (const session of sessions.activeSessions) {
      map.set(session.id, session.capabilities);
    }
    return map;
  }, [sessions.activeSessions]);

  const state = useMemo(
    () =>
      selectShareGateState({
        shareId,
        payload,
        validation,
        storedIsError: sessions.storedIsError,
        storedIsSuccess: sessions.storedIsSuccess,
        storedIsPaused: sessions.storedIsPaused,
        activeIsError: sessions.activeIsError,
        activeIsPaused: sessions.activeIsPaused,
        liveRowCount: destinations.length,
        storedSessionCount: sessions.storedSessions.length,
        isLoading: sessions.isLoading || !orgLoaded,
      }),
    [
      shareId,
      payload,
      validation,
      sessions.storedIsError,
      sessions.storedIsSuccess,
      sessions.storedIsPaused,
      sessions.activeIsError,
      sessions.activeIsPaused,
      sessions.isLoading,
      sessions.storedSessions.length,
      destinations.length,
      orgLoaded,
    ]
  );

  const { data: instancesData, refetch: refetchInstances } = useQuery({
    ...trpc.activeSessions.listInstances.queryOptions(undefined),
    enabled: shouldFetchShareCliInstances({
      organizationId,
      orgLoaded,
      gateShowsNewSession: state.showNewSession,
    }),
  });

  const reviewPr = useMemo(
    () =>
      selectShareReviewPr({
        text: payload?.text ?? '',
        showNewSession: state.showNewSession,
      }),
    [payload?.text, state.showNewSession]
  );

  const instanceRows = useMemo(
    () =>
      selectShareCliSpawnRows({
        instances: instancesData?.instances ?? [],
        organizationId,
        orgLoaded,
        gateShowsNewSession: state.showNewSession,
      }),
    [instancesData?.instances, organizationId, orgLoaded, state.showNewSession]
  );

  const abandon = useCallback(() => {
    const id = ownedShareIdRef.current;
    // Committed ids survive every gate-side clear; delivery owns consumption.
    if (id && id !== committedShareIdRef.current) {
      clearSharePayload(id);
    }
    // Never resetShareIntent here — a newly arriving intent is the layout
    // effect's to read.
  }, []);

  const dismiss = useCallback(() => {
    abandon();
    router.back();
  }, [abandon, router]);

  const handleReviewPr = useCallback(() => {
    if (!reviewPr) {
      return;
    }
    selectionHaptic();
    setPendingShareNavigation({
      href: providerPrRoutePath(reviewPr) as string,
      shareId: null,
    });
    dismiss();
  }, [dismiss, reviewPr]);

  useEffect(
    () => () => {
      const id = ownedShareIdRef.current;
      // Never resetShareIntent — layout ingest owns intent reset.
      if (id && id !== committedShareIdRef.current) {
        clearSharePayload(id);
      }
    },
    []
  );

  const commit = useCallback(
    (href: string) => {
      if (!shareId) {
        return;
      }
      selectionHaptic();
      committedShareIdRef.current = shareId;
      setPendingShareNavigation({ href, shareId });
      // Clear only this id's durable pending hint (value-scoped). A kill after
      // commit restores payload + navigation queue, but no pending id, so the
      // gate never re-opens and the navigator delivers the destination once.
      void clearPendingShareIdDraft(shareId);
      router.back();
    },
    [router, shareId]
  );

  const handleNewSession = useCallback(() => {
    if (!shareId || isSpawning) {
      return;
    }
    const selectedOrganizationId = resolveShareNewSessionOrganization({
      organizationId,
      membershipIds: memberships?.map(membership => membership.organizationId),
      // An earlier success is not proof the list is current: a refetch in
      // flight or a failed background refresh (cached data keeps `isError`
      // false) is only the previous answer, so it cannot name a target.
      membershipsSettled: membershipsFetched && !membershipsFetching,
      membershipsFailed: membershipsFailed || membershipsRefetchFailed,
      // The selected organization's own org-scoped read is the only proof it is
      // unusable: the org list can be a stale, earlier-successful page.
      selectedOrganizationAccessDenied:
        sessions.storedErrorCode === 'UNAUTHORIZED' || sessions.storedErrorCode === 'FORBIDDEN',
    });
    const base = getNewAgentSessionPath(selectedOrganizationId);
    commit(appendShareParams(base, shareId));
  }, [
    commit,
    isSpawning,
    memberships,
    membershipsFailed,
    membershipsFetching,
    membershipsFetched,
    membershipsRefetchFailed,
    organizationId,
    sessions.storedErrorCode,
    shareId,
  ]);

  const commitEnabled = isShareCommitEnabled({ orgLoaded, validation });
  const instanceRowsDisabled = !commitEnabled || isSpawning;
  const newSessionDisabled = !commitEnabled || isSpawning;

  const handleSelectDestination = useCallback(
    (row: ShareDestinationRow) => {
      if (!shareId || isSpawning) {
        return;
      }
      const admission: ShareDestinationAdmission = resolveShareDestinationAdmission({
        createdOnPlatform: row.created_on_platform,
        live: row.live,
        // A live row missing from the map has unknown capabilities, which stay
        // optimistic inside `resolveShareDestinationAdmission`.
        capabilities: capabilitiesBySessionId.get(row.session_id),
        hasFiles: resolveShareHasFiles(validation, payload?.files.length ?? 0),
      });
      if (!admission.ok) {
        // Keep the gate open and the payload staged so the user can pick
        // another destination.
        Alert.alert(admission.title, admission.message, undefined, {
          // Android back dismisses; the gate stays open for another choice.
          cancelable: true,
        });
        return;
      }
      const org = row.organization_id ?? undefined;
      const base = getAgentSessionPath(row.session_id, org) as string;
      commit(appendShareParams(base, shareId));
    },
    [capabilitiesBySessionId, commit, isSpawning, payload, shareId, validation]
  );

  const handleSpawnInstance = useCallback(
    (instance: ShareCliSpawnRow) => {
      if (!shareId || !commitEnabled || isSpawning) {
        return;
      }

      // The remote start is a relay command, so the organization subscription
      // gate never runs for it and the session would be created before the
      // model request was refused. Refuse here, before the spawn, in the same
      // words the cloud start path uses for the same organization state, and
      // with the step that ends it for the reader who may change the plan. The
      // toast already takes sonner's action shape, so the step is reachable
      // from here like it is from the inline refusal on the new-session form.
      const plan = resolveRemoteStartPlan({
        organizationId: organizationId ?? null,
        organizations: memberships,
        canManageBilling,
      });
      if (!plan.allowed) {
        // This block only runs for the plan's own refusal, so the step follows
        // the role the plan already read.
        announceTrialRefusal(plan.toast, billingAction, true);
        return;
      }

      const admission = resolveShareDestinationAdmission({
        createdOnPlatform: 'cli',
        live: true,
        capabilities: instance.capabilities,
        hasFiles: resolveShareHasFiles(validation, payload?.files.length ?? 0),
      });
      if (!admission.ok) {
        Alert.alert(admission.title, admission.message, undefined, {
          // Android back dismisses; the gate stays open for another choice.
          cancelable: true,
        });
        return;
      }

      void (async () => {
        spawnAttemptRef.current += 1;
        const attempt = spawnAttemptRef.current;
        setSpawningConnectionId(instance.connectionId);
        const operationKey = getKey(
          JSON.stringify({ connectionId: instance.connectionId, shareId })
        );
        try {
          const outcome = await spawn(instance.connectionId, undefined, { operationKey });
          // Gate has no "Run on" selection; ignore selection-reset flags.
          const action = resolveRemoteSubmitOutcome({
            outcome,
            refetchedInstances: [],
            selectedInstance: instance,
          });

          if (action.kind === 'navigate') {
            // Rotate before the suppressed-navigation early return, so a later
            // eligible spawn cannot reuse the settled key.
            rotateKey();
            if (
              !shouldCommitShareSpawnReady({
                // The retained marker keeps a committed payload through
                // dismissal/unmount, but only this share's own commit may
                // suppress its ready spawn.
                committedShareId: committedShareIdRef.current === shareId ? shareId : null,
                payloadStillStaged: peekSharePayload(shareId) !== null,
              })
            ) {
              return;
            }
            commit(
              appendShareParams(getSpawnedAgentSessionPath(action.sessionID) as string, shareId)
            );
            return;
          }

          if (action.kind === 'retryable') {
            toast.error(action.toast);
            try {
              await refetchInstances();
            } catch {
              // Stay open with the staged payload; user can retry.
            }
            return;
          }

          // A typed non-retryable rejection ends the intent.
          rotateKey();
          toast.error(action.toast);
        } finally {
          // Only the attempt that still owns the lock may clear it.
          if (spawnAttemptRef.current === attempt) {
            setSpawningConnectionId(null);
          }
        }
      })();
    },
    [
      billingAction,
      canManageBilling,
      commit,
      commitEnabled,
      getKey,
      isSpawning,
      memberships,
      organizationId,
      payload,
      refetchInstances,
      rotateKey,
      shareId,
      spawn,
      validation,
    ]
  );

  const handleRetry = useCallback(() => {
    void sessions.refetch();
  }, [sessions]);

  const showNewSession = state.showNewSession;
  const previewPayload = payload !== null && state.kind !== 'stale-share' ? payload : null;

  const header = (
    <View className="bg-background">
      <SheetHeader
        title={t('share.title')}
        onDone={dismiss}
        // Nothing to commit here: the destinations commit themselves, so the
        // header's one control closes the sheet.
        variant="close"
        topInset="ios-page-sheet"
      />
      {previewPayload ? (
        <SharePayloadPreview payload={previewPayload} validation={validation} />
      ) : null}
      {reviewPr === null && !showNewSession ? null : (
        <View className="px-4 pb-3">
          <RowGroup leadingTile>
            {reviewPr === null ? null : (
              <ConfigureRow
                icon={GitPullRequest}
                title={t('common.reviewPr')}
                subtitle={selectShareReviewPrSubtitle(reviewPr)}
                variant="action"
                accessibilityLabel={t('common.reviewPr')}
                onPress={handleReviewPr}
              />
            )}
            {showNewSession ? (
              <ConfigureRow
                icon={Plus}
                title={t('common.newSession')}
                variant="action"
                disabled={newSessionDisabled}
                accessibilityLabel={t('common.newSession')}
                onPress={handleNewSession}
              />
            ) : null}
          </RowGroup>
        </View>
      )}
    </View>
  );

  return (
    <ShareDestinationList
      headerContent={header}
      state={state}
      destinations={destinations}
      onSelect={handleSelectDestination}
      onRetry={handleRetry}
      instances={instanceRows}
      spawningConnectionId={spawningConnectionId}
      instanceRowsDisabled={instanceRowsDisabled}
      destinationsDisabled={isSpawning}
      onSpawnInstance={handleSpawnInstance}
    />
  );
}
