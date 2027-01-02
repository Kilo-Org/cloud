import { parseTimestamp } from '@kilocode/app-shared/utils';
import {
  SESSION_CARD_QUIET_AFTER_MS,
  type SessionLiveActivityContentState,
} from '@kilocode/notifications/schemas';
import { SESSION_LIVE_COMMAND_LIMIT } from '@kilocode/session-ingest-contracts/session-live-summary';

import { formatSessionTotalCost } from '@/components/agents/session-list-helpers';
import { i18n } from '@/i18n';
import { formatGlanceableCount } from '@/lib/glanceable/count-format';
import { lightColors } from '@/lib/hooks/theme-colors.generated';
import { glanceableStatusLabelKey } from '@/lib/glanceable/presentation';
import { launcherSessionUrl } from '@/lib/launcher-surfaces';

import { formatGlanceableClock } from './count-format';
import { type SessionCardScope, type SessionNotificationCard } from './session-notification';

/**
 * How one session's content maps to the Android notification's system-template
 * fields (`.specs/mobile-session-live-activity.md` "Android"). The content model
 * is the one shared type, `SessionLiveActivityContentState`, so a field added
 * for iOS renders here too; this file owns the copy and the times.
 */

const LABEL_KEYS = {
  running: glanceableStatusLabelKey('running'),
  needsInput: glanceableStatusLabelKey('needsInput'),
  scheduled: glanceableStatusLabelKey('scheduled'),
  // The Android session card intentionally names a finished idle session and a
  // failed one with its own keys; the other kinds use the shared table.
  idle: 'glanceable.finished',
  failed: 'common.failed',
} as const satisfies Record<SessionLiveActivityContentState['statusKind'], string>;

const FAILURE_KEYS = {
  provider: 'glanceable.failure.provider',
  tool: 'glanceable.failure.tool',
  cancelled: 'glanceable.failure.cancelled',
  other: 'glanceable.failure.other',
} as const;

/** The status line separator the aggregate card uses too. */
const SEPARATOR = ' · ';

/**
 * Approve is offered only when the card can disclose the whole command: a
 * missing, blank, truncated, or limit-length command would authorize text the
 * user never saw in full. The card then keeps Open alone for in-app review.
 */
function hasFullPermissionCommand(command: string | null | undefined): boolean {
  const trimmed = (command ?? '').trim();
  return (
    trimmed.length > 0 && trimmed.length < SESSION_LIVE_COMMAND_LIMIT && !trimmed.endsWith('…')
  );
}

/** True when this content asks for a permission the card can show in full. */
export function canOfferSessionApproval(content: SessionLiveActivityContentState): boolean {
  return (
    content.statusKind === 'needsInput' &&
    content.awaitingPermission &&
    content.approvalKey !== null &&
    hasFullPermissionCommand(content.permissionCommand)
  );
}

function translate(key: string): string {
  return i18n.t(key);
}

/** The localized clock time of one ISO value, or an empty string. */
function clock(value: string | null): string {
  return value === null ? '' : formatGlanceableClock(value);
}

/** The label, then the absolute time when one is known. */
function withTime(label: string, at: string): string {
  return at.length > 0 ? `${label} ${at}` : label;
}

/**
 * The label of the state. A failed card names its stop reason instead of the
 * bare "Failed" (spec "Content" rule 3).
 */
function statusLabel(content: SessionLiveActivityContentState): string {
  if (content.statusKind === 'failed') {
    return translate(FAILURE_KEYS[content.failure?.kind ?? 'other']);
  }
  return translate(LABEL_KEYS[content.statusKind]);
}

/**
 * The status line under the title. Every card except Working names the
 * absolute time of its state in the text: the wait start, the wake time, the
 * finish, or the stop. The system header time is hidden for those cards,
 * because it draws a relative age ("4m"), which the glanceable design rules
 * forbid. A permission wait then names the command the card can answer. The
 * Working line is the label alone, because the elapsed time is the system's
 * counting-up timer.
 */
function statusText(content: SessionLiveActivityContentState): string {
  const label = statusLabel(content);
  const kind = content.statusKind;
  if (kind === 'running') {
    return label;
  }
  if (kind === 'scheduled') {
    return withTime(label, clock(content.scheduledAt));
  }
  const line = withTime(label, clock(content.statusSince));
  const command = kind === 'needsInput' ? (content.permissionCommand ?? '') : '';
  return command.length > 0 ? `${line}${SEPARATOR}${command}` : line;
}

/** The one short line of a promoted Live Update: the time that fits a chip. */
function chipText(content: SessionLiveActivityContentState): string | null {
  const kind = content.statusKind;
  if (kind === 'running') {
    return null;
  }
  const at = kind === 'scheduled' ? clock(content.scheduledAt) : clock(content.statusSince);
  return at.length > 0 ? at : null;
}

/** The plan count ("3 of 7") in the app language's digits, or null. */
function planText(content: SessionLiveActivityContentState): string | null {
  const plan = content.plan;
  if (plan === null || plan === undefined || plan.total <= 0) {
    return null;
  }
  // One template, so each language places the two counts where its own grammar
  // needs them: a bare separator between them cannot be reordered.
  return i18n.t('glanceable.planProgress', {
    done: formatGlanceableCount(plan.done),
    total: formatGlanceableCount(plan.total),
  });
}

type QuietFields = Pick<
  SessionNotificationCard,
  'text' | 'whenMs' | 'quietAtMs' | 'quietWhenMs' | 'quietText'
>;

/**
 * The quiet warning of a Working card (spec "Content" rule 7). The card has one
 * system timer. Until the quiet window passes it counts the time since the
 * last status change; once the agent has reported no activity for the window,
 * the text names the warning and the timer counts the quiet time from the last
 * activity, so the warning stays right while no process runs. The card always
 * carries the quiet form and the moment it applies; the native side owns the
 * swap at that moment without a push.
 */
function quietFields(content: SessionLiveActivityContentState): QuietFields {
  const text = statusText(content);
  const plain = {
    text,
    whenMs: parseTimestamp(content.statusSince).getTime(),
    quietAtMs: 0,
    quietWhenMs: 0,
    quietText: null,
  };
  const lastActivity =
    content.lastActivityAt === null || content.lastActivityAt === undefined
      ? Number.NaN
      : parseTimestamp(content.lastActivityAt).getTime();
  if (content.statusKind !== 'running' || !Number.isFinite(lastActivity)) {
    return plain;
  }
  const quietText = `${text}${SEPARATOR}${translate('glanceable.noActivityFor')}`;
  return {
    ...plain,
    quietAtMs: lastActivity + SESSION_CARD_QUIET_AFTER_MS,
    quietWhenMs: lastActivity,
    quietText,
  };
}

/** The system-notification card for one content state. */
export function buildSessionNotificationCard(
  content: SessionLiveActivityContentState,
  scope: SessionCardScope
): SessionNotificationCard {
  const title = (content.title ?? '').trim();
  const statusSince = parseTimestamp(content.statusSince).getTime();
  const stateAt =
    content.statusKind === 'scheduled' && content.scheduledAt !== null
      ? parseTimestamp(content.scheduledAt).getTime()
      : statusSince;
  const waiting = content.statusKind === 'needsInput';
  const canApprove = canOfferSessionApproval(content);
  const timed = content.statusKind === 'running' && Number.isFinite(statusSince);
  return {
    sessionId: content.sessionId,
    userId: scope.userId,
    organizationId: scope.organizationId,
    title: title.length > 0 ? title : translate('common.agent'),
    subText: planText(content),
    // The cost so far, by the app's one cost rule: a small cost is exact or
    // absent, never a false zero. It goes only to the expanded part of the
    // notification (spec "Android: the notification" rule 5).
    expandedText: formatSessionTotalCost(content.costMicrodollars),
    compactText: chipText(content),
    openLabel: translate('glanceable.openSession'),
    openUrl: launcherSessionUrl(content.sessionId),
    approveLabel: canApprove ? translate('common.approve') : null,
    approvalKey: canApprove ? content.approvalKey : null,
    approveCommandShown: canApprove,
    ...(timed
      ? quietFields(content)
      : {
          text: statusText(content),
          whenMs: Number.isFinite(stateAt) ? stateAt : 0,
          quietAtMs: 0,
          quietWhenMs: 0,
          quietText: null,
        }),
    chronometer: timed,
    promotion: true,
    color: waiting ? lightColors.warn : lightColors.primary,
  };
}
