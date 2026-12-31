import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type AccessibilityActionEvent, Pressable, View, type ViewInstance } from 'react-native';
import { useTranslation } from 'react-i18next';

import { glanceableStatusKind } from '@kilocode/app-shared/glanceable-agents-snapshot';

import { SessionRow } from '@/components/ui/session-row';
import { requestA11yFocus } from '@/lib/a11y/announce';
import { prefetchSessionTranscript } from '@/lib/agent-session-cache';
import { type AgentSessionSortBy, getAgentSessionTimestamp } from '@/lib/agent-session-sort';
import { useRelativeTimeBucketNow } from '@/lib/hooks/use-now-ticker';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { deviceTimeZone } from '@/lib/intl-cache';
import {
  isAttentionAcked,
  reconcileSessionAttention,
  sessionAttentionRaiseId,
  shouldShowNeedsInput,
  useSessionAttentionHydration,
  useSessionAttentionRevision,
} from '@/lib/session-attention';
import { sessionBranchLabel } from '@/lib/session-branch-label';
import { openSessionPr } from '@/lib/session-pr-navigation';
import { namedSessionTitle, useUserSessionTitlesRevision } from './session-detail-rename-state';
import {
  composeStoredSessionSpokenMeta,
  composeStoredSessionVisibleMeta,
  formatScheduledWake,
  formatSessionTotalCost,
  storedSessionEyebrowLabel,
  storedSessionEyebrowState,
} from './session-list-helpers';
import { composeSessionProvenanceSubtitle } from './session-provenance-subtitle';
import { sectionAwareTimeMeta } from './session-row-time-meta';
import { sessionTranscriptQueryOptions } from './session-transcript-page';
import { createPreviewPrefetchIntent } from './session-preview-prefetch-intent';
import { selectRowPlatformPresentation, SessionPlatformIcon } from './session-platform-icon';
import { openSessionPreviewStore } from './session-preview-state';
import { formatSpokenCost, sessionRowAccessibilityLabel } from './session-row-accessibility-label';

/** Container shape only. `'list'` (default) is the flat-list row: the strip
 * and the content start at the 14pt gutter, with a hairline under all but the
 * last row. `'card'` keeps the row's divider off (`last`) for a card that
 * draws its own edge. Content flags (`live`, `needsInput`, `subtitle`, `meta`,
 * `metaWhileLive`) are passed identically in both. */
export type RowVariant = 'list' | 'card';

type StoredSessionRowProps = {
  session: {
    session_id: string;
    title: string | null;
    git_url: string | null;
    cloud_agent_session_id: string | null;
    created_on_platform: string;
    created_at: string;
    updated_at: string;
    git_branch: string | null;
    status: string | null;
    status_updated_at: string | null;
    /**
     * ISO-8601 wake time for a `scheduled` session, when the row carries one.
     * Stored history rows have no wake time today (the column does not exist),
     * so it is optional and the row falls back to the `SCHEDULED` label alone.
     */
    scheduledAt?: string | null;
    total_cost_microdollars: number | null;
    associatedPr?: { number: number; url?: string | null } | null;
  };
  /**
   * Which timestamp drives the row's relative meta label. The list
   * section the session lands in and the timestamp shown here are
   * both computed from this same field, so the two never contradict.
   */
  sortBy: AgentSessionSortBy;
  onPress: () => void;
  onDelete?: () => void;
  onRename?: (newTitle: string) => void;
  /** Container shape: see `RowVariant`. Defaults to `'list'`. */
  variant?: RowVariant;
  /**
   * Whether the row is fully interactive. `false` removes the long-press
   * preview (and gates any rename/delete/copy-id actions it owns).
   * Tap is preserved either way. Defaults to `true`.
   */
  interactive?: boolean;
  /**
   * Forwarded to the base `SessionRow` live dot. Defaults to `false` for
   * callers that do not supply liveness.
   */
  live?: boolean;
  /**
   * Forwarded to the base `SessionRow` meta-while-live opt-in. Defaults to
   * `false` so existing call sites are unchanged.
   */
  metaWhileLive?: boolean;
  /**
   * Heading of the date section this row renders under, when it has one. A row
   * whose relative label would restate that heading shows its clock time
   * instead (see `sectionAwareTimeMeta`). Callers without date sections, such
   * as the share sheet, omit it.
   */
  sectionTitle?: string | null;
  /** The zone the section heading above this row was grouped in. Omitting it
   * reads the device zone, which is right only for a row with no heading. */
  timeZone?: string;
  /** The shared local calendar day of the grouping clock the section heading
   * was grouped with, so the row does not recompute it. */
  todayIndex?: number;
};

export function StoredSessionRow({
  session,
  sortBy,
  onPress,
  onDelete,
  onRename,
  variant = 'list',
  interactive = true,
  live = false,
  metaWhileLive = false,
  sectionTitle = null,
  timeZone,
  todayIndex,
}: Readonly<StoredSessionRowProps>) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const rowRef = useRef<ViewInstance>(null);
  const timestamp = getAgentSessionTimestamp(session, sortBy);
  // The scheduled branch keys off the status, not the `live` flag: a stored
  // history row with status `scheduled` reads SCHEDULED (label only) rather
  // than Idle. A stored row has no wake time today, so `scheduledWake` is null
  // and the label carries no clock time.
  const isScheduled = session.status === 'scheduled';
  // The row's time label is derived from the clock this row reads, not from a
  // `Date.now()` hidden behind the render: React Compiler memoizes the label
  // against its traced inputs, so a mounted row kept the instant it first
  // painted. Snap the shared 10-second ticker to this row's active relative-time
  // unit so an unchanged label does not re-render the row or re-run the `Intl`
  // and accessibility derivations; a missing timestamp does not subscribe. A
  // scheduled row also draws a clock time from the device time zone and
  // 12/24-hour setting, so keep its clock live on every tick to re-derive the
  // wake label when either device setting changes. A sectioned row counts
  // calendar days in its section's zone, so quantize against that day's local
  // midnight, and keep its clock live too while it renders a section-aware
  // clock time, which follows the device 12/24-hour setting.
  const refreshScheduledWake = isScheduled && Boolean(session.scheduledAt);
  const sectionTimeZone = sectionTitle ? (timeZone ?? deviceTimeZone()) : undefined;
  const rendersSectionClock = useCallback(
    (quantizedNowMs: number) =>
      sectionAwareTimeMeta(timestamp, sectionTitle, {
        nowMs: quantizedNowMs,
        timeZone: sectionTimeZone,
      }).clock !== null,
    [timestamp, sectionTitle, sectionTimeZone]
  );
  const now = useRelativeTimeBucketNow(timestamp, {
    refreshOnTick: refreshScheduledWake,
    calendarDayTimeZone: sectionTimeZone,
    needsLiveClock: sectionTitle ? rendersSectionClock : undefined,
  });
  // The backend names an unnamed session with a raw ISO placeholder
  // ("New session - 2026-09-22T02:05:22.778Z"); it is not a name the user
  // should see. `namedSessionTitle` uses the shared display helper and keeps
  // a placeholder-shaped title saved by a user. The subscription repaints
  // the row once the durable record hydrates after a cold start.
  useUserSessionTitlesRevision();
  const title =
    namedSessionTitle(session.title, session.session_id) ?? t('agents.sessionRow.untitled');
  // Seed Rename with the same visible title. The server's creation-default
  // title is hidden; a placeholder-shaped title saved by a user is retained.
  // Both save paths refuse an unchanged or blank value.
  const renameInitialValue = namedSessionTitle(session.title, session.session_id) ?? '';
  const agentLabel = storedSessionEyebrowLabel(session);
  // Tint by what the eyebrow names, never by its string: the label predicate
  // decides, so a translated word pins to one token in every script (the hash
  // of a translation would drift per locale and split identical rows), and a
  // repository named like a label cannot read as one. The repository, the
  // origin and the agent type label the row's context, so each takes the muted
  // pair and the session title leads.
  const agentState = storedSessionEyebrowState(session);
  const canManage = interactive && Boolean(onDelete) && Boolean(onRename);
  const scheduledWake =
    isScheduled && session.scheduledAt ? formatScheduledWake(session.scheduledAt) : null;

  const revision = useSessionAttentionRevision();
  const hydration = useSessionAttentionHydration();
  const raiseId = sessionAttentionRaiseId(session.status_updated_at, session.status);
  // The ack store answers "not acked" for every raise while it loads, so the
  // row holds its badge until the phase settles instead of drawing one that a
  // restored ack would take away.
  const needsInput = shouldShowNeedsInput({
    status: session.status,
    hydration,
    isAcked: isAttentionAcked(session.session_id, { raiseId, status: session.status }),
  });
  useEffect(() => {
    reconcileSessionAttention(session.session_id, session.status, session.status_updated_at);
  }, [session.session_id, session.status, session.status_updated_at, revision]);

  const statusKind = session.status === null ? null : glanceableStatusKind(session.status);

  const [prefetchIntent] = useState(createPreviewPrefetchIntent);
  const prefetchTranscript = () => {
    if (!canManage) {
      return;
    }
    void prefetchSessionTranscript(queryClient, sessionTranscriptQueryOptions(session.session_id));
  };
  // Cancel pending hold intent whenever the row loses its interactive actions,
  // switches session, or unmounts, so an abandoned gesture cannot fetch later.
  useEffect(() => {
    function resetPreviewPrefetchIntent() {
      prefetchIntent.reset();
    }
    return resetPreviewPrefetchIntent;
  }, [canManage, prefetchIntent, session.session_id]);

  const handleLongPress = () => {
    prefetchIntent.fireNow(prefetchTranscript);
    openSessionPreviewStore({
      sessionId: session.session_id,
      title,
      initialRenameValue: renameInitialValue,
      onOpen: onPress,
      live,
      status: session.status,
      statusUpdatedAt: session.status_updated_at,
      totalCostMicrodollars: session.total_cost_microdollars,
      restoreFocus: () => {
        requestA11yFocus(rowRef);
      },
      onCopySessionId: () => {
        // Load the clipboard/action module at press time: the mounted row test
        // runs in a node environment that cannot load `expo-clipboard`.
        void (async () => {
          const { copySessionId } = await import('./session-row-actions');
          await copySessionId(session.session_id);
        })();
      },
      onViewPr: session.associatedPr
        ? () => {
            void openSessionPr(session.associatedPr?.url, t('common.pullRequest'));
          }
        : undefined,
      onRename,
      onDelete,
    });
  };

  const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
    if (event.nativeEvent.actionName === 'manage') {
      prefetchIntent.reset();
      handleLongPress();
    }
  };

  const handlePress = () => {
    prefetchIntent.reset();
    onPress();
  };

  // Visible and spoken meta mirror `formatMeta(timestamp)`. When `needsInput`
  // wins, the right eyebrow shows `NEEDS INPUT` and meta is NOT rendered.
  // When a cost is present, both forms fold it in first (matches the row's
  // "$0.12 · time" order). Needs-input sessions have no persisted cost. A
  // scheduled row shows `SCHEDULED · <wake>` instead, so its spoken meta is
  // the wake (null on a stored row, which carries none).
  // A row under the section its relative label would restate (`YESTERDAY` under
  // the Yesterday heading) shows its clock time instead, and speaks the same
  // clock time rather than repeating the heading. Otherwise it speaks the same
  // calendar-day label it draws, so the two can never name different days.
  const timeMeta = sectionAwareTimeMeta(timestamp, sectionTitle, {
    nowMs: now,
    timeZone: sectionTimeZone ?? timeZone,
    todayIndex,
  });
  const visibleMeta = composeStoredSessionVisibleMeta(
    formatSessionTotalCost(session.total_cost_microdollars),
    timeMeta.visible
  );
  const spokenTime = timeMeta.spoken;
  const storedSpokenMeta = needsInput
    ? null
    : composeStoredSessionSpokenMeta(formatSpokenCost(session.total_cost_microdollars), spokenTime);
  // A scheduled row shows `SCHEDULED · <wake>` instead of the timestamp meta,
  // so it speaks the wake (null on a stored row, which carries none).
  const spokenMeta = isScheduled ? scheduledWake : storedSpokenMeta;

  // Provenance subtitle: list rows show "branch · #N", card rows keep the
  // branch-only subtitle. The branch decodes once, and the spoken label reuses
  // that value (branch text plus the "pull request N" phrase, with the PR
  // phrase only on the list variant).
  const branchLabel = sessionBranchLabel(session.git_branch);
  const subtitle =
    variant === 'card'
      ? branchLabel
      : composeSessionProvenanceSubtitle({
          branchLabel,
          prNumber: session.associatedPr?.number,
        });
  const spokenPrNumber = variant === 'card' ? null : (session.associatedPr?.number ?? null);

  // Platform icon only on the Agents list variant, and only while the
  // eyebrow draws no status glyph (a glyph beside the status mark
  // reads as a stray second mark). A scheduled row draws its Clock, so it
  // suppresses the platform mark and the spoken origin with it. Home cards
  // stay byte-identical (platformIcon defaults to undefined).
  const { iconKind: platformIconKind, spokenPlatform: a11yPlatform } =
    selectRowPlatformPresentation({
      platform: session.created_on_platform,
      variant,
      needsInput,
      statusGlyph: live || isScheduled,
      gitUrl: session.git_url,
    });
  const platformIcon =
    platformIconKind != null ? (
      <View accessible={false} testID={`platform-icon-${platformIconKind}`}>
        <SessionPlatformIcon
          platform={session.created_on_platform}
          size={12}
          color={colors.mutedSoft}
        />
      </View>
    ) : undefined;

  const handlePressIn = canManage
    ? () => {
        // A fresh press starts a new gesture even if the previous one ended
        // through the rotor manage action without an onPressOut.
        prefetchIntent.reset();
        prefetchIntent.start(prefetchTranscript);
      }
    : undefined;
  const handlePressOut = canManage
    ? () => {
        // Ending the press completes this gesture, so the next press starts
        // with a fresh one-shot prefetch budget.
        prefetchIntent.reset();
      }
    : undefined;

  return (
    <Pressable
      ref={rowRef}
      onPress={handlePress}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      onLongPress={canManage ? handleLongPress : undefined}
      accessibilityRole="button"
      accessibilityLabel={sessionRowAccessibilityLabel({
        title,
        needsInput,
        live: variant === 'list' && live,
        // Only the scheduled kind is named here: other stored rows keep the
        // static LIVE word / no status word, unchanged.
        statusKind: isScheduled ? 'scheduled' : null,
        badge: agentLabel,
        meta: spokenMeta,
        subtitle: branchLabel,
        prNumber: spokenPrNumber,
        platform: a11yPlatform,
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
        meta={visibleMeta}
        live={live}
        statusKind={statusKind}
        scheduledWake={scheduledWake}
        metaWhileLive={metaWhileLive}
        needsInput={needsInput}
        platformIcon={platformIcon}
        last={variant === 'card' ? true : undefined}
      />
    </Pressable>
  );
}
