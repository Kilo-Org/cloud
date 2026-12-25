/* eslint-disable max-lines -- The live row keeps its metadata, accessibility label, and long-press actions together. */
import { useQueryClient } from '@tanstack/react-query';
import { memo, useEffect, useMemo, useRef } from 'react';

import { glanceableStatusKind } from '@kilocode/app-shared/glanceable-agents-snapshot';

import { buildActiveSessionsTrayInput } from '@/lib/active-sessions-live';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { useOrganization } from '@/lib/organization-context';
import { resolveSessionPrTapTarget } from '@/lib/session-pr-navigation';
import { type AccessibilityActionEvent, Pressable, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { SessionRow } from '@/components/ui/session-row';
import { refreshActiveSessionsNow } from '@/lib/active-sessions-live-sync';
import { prefetchSessionTranscript } from '@/lib/agent-session-cache';
import { type ActiveSession } from '@/lib/hooks/use-agent-sessions';
import { useRelativeTimeBucketNow } from '@/lib/hooks/use-now-ticker';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  isAttentionAcked,
  reconcileSessionAttention,
  shouldShowNeedsInput,
  useSessionAttentionHydration,
  useSessionAttentionRevision,
} from '@/lib/session-attention';
import { sessionBranchLabel } from '@/lib/session-branch-label';
import { useTRPC } from '@/lib/trpc';
import { exitRemoteSessionFromList } from './exit-remote-session-from-list';
import { useRemoteSessionExitConfirmation } from './remote-session-exit-alert';
import { namedSessionTitle, useUserSessionTitlesRevision } from './session-detail-rename-state';
import {
  activeSessionMetaTimestamp,
  canExitSessionFromList,
  composeActiveSessionVisibleMeta,
  formatScheduledWake,
  formatSessionTotalCost,
  remoteMeta,
  remoteSessionEyebrowLabel,
  remoteSessionEyebrowState,
  selectRemoteRowSpokenMeta,
} from './session-list-helpers';
import { composeSessionProvenanceSubtitle } from './session-provenance-subtitle';
import { sessionTranscriptQueryOptions } from './session-transcript-page';
import { selectRowPlatformPresentation, SessionPlatformIcon } from './session-platform-icon';
import { openSessionPreviewStore } from './session-preview-state';
import { type RowVariant } from './session-row';
import {
  formatSpokenCost,
  formatSpokenTimeAgo,
  sessionRowAccessibilityLabel,
} from './session-row-accessibility-label';
import { useUserWebConnection } from './user-web-connection-provider';

type RemoteSessionRowProps = {
  session: ActiveSession;
  onPress: (session: ActiveSession) => void;
  /** Renames a session from the long-press preview; hoisted by the list. */
  onRename?: (sessionId: string, title: string) => void;
  /** Container shape: see `RowVariant`. Defaults to `'list'`. */
  variant?: RowVariant;
  /** See `StoredSessionRowProps.interactive`. Defaults to `true`. */
  interactive?: boolean;
};

/**
 * Opens a session's associated PR through the provider-aware route.
 * The native router and browser imports are lazy: they cannot load under the
 * mounted row tests' node environment, and only the long-press entry reaches
 * them.
 */
async function openSessionPr(url: string | null | undefined, label: string): Promise<void> {
  const target = resolveSessionPrTapTarget({ url });
  if (target.kind === 'in-app') {
    const { router } = await import('expo-router');
    router.push(target.href);
    return;
  }
  const { openExternalUrl } = await import('@/lib/external-link');
  await openExternalUrl(target.url, { label });
}

export const RemoteSessionRow = memo(function RemoteSessionRow({
  session,
  onPress,
  onRename,
  variant = 'list',
  interactive = true,
}: Readonly<RemoteSessionRowProps>) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const connection = useUserWebConnection();
  const { confirmExit, exitDialog } = useRemoteSessionExitConfirmation();
  const { organizationId, isLoaded } = useOrganization();
  const authEpoch = currentAuthEpoch();
  const refreshScope = useMemo(
    () => ({
      queryKey: trpc.activeSessions.list.queryKey(buildActiveSessionsTrayInput(organizationId)),
      authEpoch,
      isLoaded,
    }),
    [trpc, organizationId, authEpoch, isLoaded]
  );
  const currentRefreshScope = useRef<typeof refreshScope | null>(refreshScope);
  currentRefreshScope.current = refreshScope;
  useEffect(() => {
    currentRefreshScope.current = refreshScope;
    return () => {
      currentRefreshScope.current = null;
    };
  }, [refreshScope]);
  const exitingRef = useRef(false);
  // One derivation for the visible label, the spoken label and the rename
  // prompt: the server's creation-default title (`New session - <ISO
  // timestamp>`) is an internal marker, never row copy, so a creation
  // placeholder title reads as "Untitled session" — the row falls back to the
  // localized unnamed name the same way the session header does.
  // `namedSessionTitle` makes that judgement through the shared
  // `sessionDisplayTitle` helper and additionally keeps a placeholder-shaped
  // title the user's own rename wrote, so the same label feeds the row, the
  // accessibility label, and the rename prompt. The subscription repaints the
  // row once the durable record hydrates after a cold start.
  const titlesRevision = useUserSessionTitlesRevision();
  // Same seeding as the stored row: a session the backend has not named yet
  // opens an empty rename field instead of the `New session - <ISO>` machine
  // string, and the save paths reject an unchanged or blank value. A title the
  // user's own rename wrote is still seeded, so a chosen name is not blanked.
  const renameInitialValue = namedSessionTitle(session.title, session.id) ?? '';
  const canManage = interactive;

  const revision = useSessionAttentionRevision();
  const hydration = useSessionAttentionHydration();
  const isScheduled = session.status === 'scheduled';
  const metaTimestamp = activeSessionMetaTimestamp(session);
  // Snap the shared 10s ticker to this row's active relative-time unit so an
  // unchanged label does not re-render it; a missing timestamp does not subscribe.
  // A scheduled row also draws a clock time from the device time zone and
  // 12/24-hour setting, so keep its clock live on every tick to re-derive the
  // wake label when either device setting changes.
  const refreshScheduledWake = isScheduled && Boolean(session.scheduledAt);
  const now = useRelativeTimeBucketNow(metaTimestamp, { refreshOnTick: refreshScheduledWake });
  // The ack store is the one input to the row that is not `session`: an ack
  // bumps the shared revision, so the flag re-derives when it ticks. A parent
  // re-render with an unchanged payload and no ack reuses this result.
  const needsInput = useMemo(
    () => {
      const raiseId = session.statusUpdatedAt ?? session.status;
      return shouldShowNeedsInput({
        status: session.status,
        hydration,
        isAcked: isAttentionAcked(session.id, { raiseId, status: session.status }),
      });
    },
    // eslint-disable-next-line react/exhaustive-deps -- the revision and the hydration phase are real inputs: `isAttentionAcked` reads the ack store, and the flag is held until that store's phase settles, so it must re-derive when either changes.
    [session, revision, hydration]
  );
  useEffect(() => {
    reconcileSessionAttention(session.id, session.status, null);
  }, [session.id, session.status, revision]);

  const canExit = canExitSessionFromList(session);
  const statusKind = glanceableStatusKind(session.status);
  // Provenance subtitle: list rows show "branch · #N", card rows keep the
  // branch-only subtitle. The branch decodes once, and the spoken label names
  // the same decoded text.
  const branchLabel = sessionBranchLabel(session.gitBranch);
  const subtitle =
    variant === 'card'
      ? branchLabel
      : composeSessionProvenanceSubtitle({
          branchLabel,
          prNumber: session.associatedPr?.number,
        });
  const { title, agentLabel, agentState, spokenPrNumber, scheduledWake, spokenMeta } =
    useMemo(() => {
      const scheduledWakeValue =
        isScheduled && session.scheduledAt ? formatScheduledWake(session.scheduledAt) : null;
      const timeSpoken = metaTimestamp ? formatSpokenTimeAgo(metaTimestamp, now) : null;
      return {
        title: namedSessionTitle(session.title, session.id) ?? t('agents.sessionRow.untitled'),
        agentLabel: remoteSessionEyebrowLabel(session),
        // Tint by what the eyebrow names, never by its string: the state word is
        // catalog copy, so its text hashes to a different hue per locale.
        agentState: remoteSessionEyebrowState(session),
        spokenPrNumber: variant === 'card' ? null : (session.associatedPr?.number ?? null),
        scheduledWake: scheduledWakeValue,
        spokenMeta: selectRemoteRowSpokenMeta({
          variant,
          scheduled: isScheduled,
          scheduledWake: scheduledWakeValue,
          needsInput,
          costSpoken: formatSpokenCost(session.totalCostMicrodollars),
          timeSpoken,
        }),
      };
      // eslint-disable-next-line react/exhaustive-deps -- the titles revision and the sampled clock are real inputs: `namedSessionTitle` reads the recorded-titles store, and `formatSpokenTimeAgo` reads the clock, so both must re-derive when they tick.
    }, [session, variant, needsInput, t, titlesRevision, now]);

  // Tray rows are always live: the eyebrow draws the status glyph from the
  // shared derivation, so the platform glyph has no slot beside it (and the
  // spoken label withholds the platform with the icon).
  const { iconKind: platformIconKind, spokenPlatform } = useMemo(
    () =>
      selectRowPlatformPresentation({
        platform: session.createdOnPlatform,
        variant,
        needsInput,
        statusGlyph: true,
        gitUrl: session.gitUrl,
      }),
    [session, variant, needsInput]
  );
  const platformIcon = useMemo(
    () =>
      platformIconKind != null ? (
        <View accessible={false} testID={`platform-icon-${platformIconKind}`}>
          <SessionPlatformIcon
            platform={session.createdOnPlatform}
            size={12}
            color={colors.mutedSoft}
          />
        </View>
      ) : undefined,
    [platformIconKind, session.createdOnPlatform, colors.mutedSoft]
  );

  const refreshActiveList = async () => {
    const { queryKey } = refreshScope;
    const query = queryClient.getQueryCache().find({ queryKey, exact: true });
    const isCurrent = () =>
      refreshScope.isLoaded &&
      currentRefreshScope.current === refreshScope &&
      isCurrentAuthEpoch(refreshScope.authEpoch) &&
      !isSignOutActive() &&
      query === queryClient.getQueryCache().find({ queryKey, exact: true });
    if (!isCurrent()) {
      return;
    }
    if (await refreshActiveSessionsNow(queryKey)) {
      return;
    }
    if (isCurrent()) {
      await queryClient.invalidateQueries({ queryKey, exact: true });
    }
  };

  const handleExit = () => {
    void exitRemoteSessionFromList({
      confirm: confirmExit,
      sendExit: async () => {
        await connection.sendCommand(
          session.id,
          'exit_cli',
          { protocolVersion: 1 },
          session.connectionId
        );
      },
      refreshActiveList,
      inFlight: exitingRef,
    });
  };

  const handleLongPress = () => {
    if (exitingRef.current) {
      return;
    }
    openSessionPreviewStore({
      sessionId: session.id,
      title,
      initialRenameValue: renameInitialValue,
      onOpen: () => {
        onPress(session);
      },
      live: true,
      statusKind: glanceableStatusKind(session.status),
      needsInput,
      status: session.status,
      statusUpdatedAt: session.statusUpdatedAt,
      totalCostMicrodollars: session.totalCostMicrodollars ?? null,
      onCopySessionId: () => {
        // Load the clipboard/action module at press time: the mounted row test
        // runs in a node environment that cannot load `expo-clipboard`.
        void (async () => {
          const { copySessionId } = await import('./session-row-actions');
          await copySessionId(session.id);
        })();
      },
      onViewPr: session.associatedPr
        ? () => {
            void openSessionPr(session.associatedPr?.url, t('common.pullRequest'));
          }
        : undefined,
      onRename: onRename
        ? newTitle => {
            onRename(session.id, newTitle);
          }
        : undefined,
      onExit: canExit ? handleExit : undefined,
    });
  };

  const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
    if (event.nativeEvent.actionName === 'manage') {
      handleLongPress();
    }
  };

  const handlePressIn = canManage
    ? () => {
        void prefetchSessionTranscript(queryClient, sessionTranscriptQueryOptions(session.id));
      }
    : undefined;

  return (
    <Pressable
      onPress={() => {
        onPress(session);
      }}
      onPressIn={handlePressIn}
      onLongPress={canManage ? handleLongPress : undefined}
      accessibilityRole="button"
      accessibilityLabel={sessionRowAccessibilityLabel({
        title,
        needsInput,
        // Tray rows are always live: the glyph below draws the shared
        // derivation's kind, and the spoken label names the same state.
        live: true,
        statusKind,
        badge: agentLabel,
        meta: spokenMeta,
        subtitle: branchLabel,
        prNumber: spokenPrNumber,
        platform: spokenPlatform,
      })}
      accessibilityActions={
        canManage ? [{ name: 'manage', label: t('agents.sessionRow.actions') }] : undefined
      }
      onAccessibilityAction={canManage ? handleAccessibilityAction : undefined}
      className="active:opacity-70"
    >
      <SessionRow
        agentLabel={agentLabel}
        agentState={agentState}
        title={title}
        subtitle={subtitle}
        meta={composeActiveSessionVisibleMeta(
          formatSessionTotalCost(session.totalCostMicrodollars),
          remoteMeta(session, now)
        )}
        live
        statusKind={statusKind}
        scheduledWake={scheduledWake}
        needsInput={needsInput}
        metaWhileLive
        platformIcon={platformIcon}
        last={variant === 'card' ? true : undefined}
      />
      {exitDialog}
    </Pressable>
  );
});
