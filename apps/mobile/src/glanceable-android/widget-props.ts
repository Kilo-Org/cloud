import {
  type GlanceableAgentsSnapshot,
  isTerminalGlanceableStatus,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  buildHomeWidgetPresentation,
  emptyHomeWidgetDetails,
  type HomeWidgetData,
  type HomeWidgetPresentation,
} from '@kilocode/app-shared/home-widget';
import { type TOptions } from 'i18next';

import {
  ageGlanceableSnapshot,
  type GlanceableClockFormat,
  type GlanceableCountFormat,
  glanceableCountLines,
  glanceableScheduledAt,
  glanceableSpokenLabel,
  glanceableStatusCopyKey,
  type GlanceableSurfaceFlags,
  type GlanceableTranslate,
  primaryGlanceableCount,
  resolveGlanceableStatus,
} from '@/lib/glanceable/presentation';
import { getSurfaceExtras, type GlanceableActionFeedback } from '@/lib/glanceable/surface-extras';

import {
  type AndroidWidgetCount,
  type AndroidWidgetHomeCopy,
  buildAndroidHomeCopy,
} from './home-copy';

/** Home-only titles never enter the counts-only ongoing notification snapshot. */
export type AndroidWidgetProps = {
  home?: HomeWidgetPresentation;
  homeCopy: AndroidWidgetHomeCopy;
  // Existing count props remain readable for persisted pre-Home presentations.
  statusLine: string | null;
  countLines: AndroidWidgetCount[];
  primaryLabel: string | null;
  scheduledTime: string | null;
  actionFeedback: GlanceableActionFeedback;
  actions: {
    approve: boolean;
    newAgent: boolean;
    approveLabel: string;
    newAgentLabel: string;
  };
  accessibilityLabel: string;
};

/** Signed-out and privacy surfaces override the separately scoped Home data. */
function homeSnapshotFor(
  snapshot: GlanceableAgentsSnapshot,
  flags: GlanceableSurfaceFlags,
  homeData: HomeWidgetData
): HomeWidgetData['snapshot'] {
  if (flags.signedOut) {
    return { ...snapshot, status: 'signed_out' };
  }
  if (flags.orgInvalid) {
    return { ...snapshot, status: 'privacy' };
  }
  if (isTerminalGlanceableStatus(snapshot.status)) {
    return snapshot;
  }
  return homeData.snapshot;
}

/** Platform localization only; priority, privacy, retention and wake policy are shared. */
// eslint-disable-next-line max-params -- retain existing injected formatters and accept separately scoped Home-only data
export function buildAndroidWidgetProps(
  snapshot: GlanceableAgentsSnapshot,
  flags: GlanceableSurfaceFlags,
  translate: GlanceableTranslate,
  formatCount: GlanceableCountFormat = String,
  formatClock: GlanceableClockFormat = String,
  homeData?: HomeWidgetData
): AndroidWidgetProps {
  const status = resolveGlanceableStatus(snapshot, flags);
  const showCounts = status === 'happy' || status === 'stale';
  const primary = showCounts ? primaryGlanceableCount(snapshot) : null;
  const statusKey = glanceableStatusCopyKey(snapshot, flags);
  const resolvedHomeData = homeData ?? { snapshot, details: emptyHomeWidgetDetails() };
  const home = buildHomeWidgetPresentation(
    { ...resolvedHomeData, snapshot: homeSnapshotFor(snapshot, flags, resolvedHomeData) },
    Date.now()
  );
  const feedback = home.status === 'content' ? getSurfaceExtras().actionFeedback : null;
  const scheduledAt = showCounts ? glanceableScheduledAt(snapshot) : null;
  // Both platforms name the empty state by its New agent action.
  const copy = (key: string, options?: TOptions): string =>
    translate(key === 'glanceable.empty' ? 'glanceable.noneWaiting' : key, options);
  return {
    home,
    homeCopy: buildAndroidHomeCopy(home, translate, formatCount, formatClock, feedback),
    statusLine: statusKey === null ? null : copy(statusKey),
    countLines: (showCounts ? glanceableCountLines(snapshot) : []).map(line => ({
      kind: line.kind,
      count: formatCount(line.count),
      label: translate(line.key),
    })),
    primaryLabel: primary === null ? null : translate(primary.key),
    scheduledTime: scheduledAt === null ? null : formatClock(scheduledAt),
    actionFeedback: feedback,
    actions: {
      approve: home.canApprove,
      newAgent: home.canCreate,
      approveLabel: translate('common.approve'),
      newAgentLabel: translate('glanceable.newAgent'),
    },
    accessibilityLabel: glanceableSpokenLabel(snapshot, flags, copy, formatCount),
  };
}

/**
 * Keep counts, status, wake time, footer and the New agent action on lock-screen
 * instances while dropping every private session title, approval affordance,
 * and title-bearing spoken label. Never mutates the cached Home props.
 */
export function redactWidgetPropsForKeyguard(props: AndroidWidgetProps): AndroidWidgetProps {
  const { home } = props;
  return {
    ...props,
    ...(home === undefined
      ? {}
      : {
          home: {
            ...home,
            primaryTitle: null,
            waitingAgents: [],
            scheduledAgents: [],
            approvalKey: null,
            canApprove: false,
          },
        }),
    homeCopy: {
      ...props.homeCopy,
      title: null,
      waitingAgents: [],
      scheduledAgents: [],
      actionLine: null,
      approveFailed: '',
      accessibilityLabel: props.homeCopy.keyguardAccessibilityLabel,
    },
    actionFeedback: null,
    actions: {
      ...props.actions,
      approve: false,
    },
    accessibilityLabel: props.homeCopy.keyguardAccessibilityLabel,
  };
}

/** Aging the Home widget never overwrites confirmed counts or checkedAt. */
// eslint-disable-next-line max-params -- preserve existing injected-format API and separate Home-only data
export function buildCurrentWidgetProps(
  snapshot: GlanceableAgentsSnapshot,
  translate: GlanceableTranslate,
  formatCount: GlanceableCountFormat,
  formatClock: GlanceableClockFormat,
  homeData?: HomeWidgetData
): AndroidWidgetProps {
  return buildAndroidWidgetProps(
    ageGlanceableSnapshot(snapshot),
    {},
    translate,
    formatCount,
    formatClock,
    homeData ?? { snapshot, details: emptyHomeWidgetDetails() }
  );
}

function lockedHomePresentation(status: 'signed_out' | 'privacy'): HomeWidgetPresentation {
  return {
    status,
    primaryKind: null,
    primaryCount: 0,
    secondaryCounts: [],
    checkedAt: null,
    stale: false,
    scheduledAt: null,
    awaitingUpdate: false,
    primaryTitle: null,
    waitingAgents: [],
    scheduledAgents: [],
    canCreate: false,
    canApprove: false,
    approvalKey: null,
  };
}

/** No account behind a gallery/new-install widget: never invent an empty authenticated tray. */
export function buildGenericWidgetProps(
  translate: (key: string) => string,
  status: 'signed_out' | 'privacy' = 'signed_out'
): AndroidWidgetProps {
  const home = lockedHomePresentation(status);
  const homeCopy = buildAndroidHomeCopy(home, key => translate(key), String, String, null);
  const statusLine = homeCopy.status ?? '';
  return {
    home,
    homeCopy,
    statusLine,
    countLines: [],
    primaryLabel: null,
    scheduledTime: null,
    actionFeedback: null,
    actions: {
      approve: false,
      newAgent: false,
      approveLabel: translate('common.approve'),
      newAgentLabel: translate('glanceable.newAgent'),
    },
    accessibilityLabel: statusLine,
  };
}
