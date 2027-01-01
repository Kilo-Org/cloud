import { GLANCEABLE_STATUS_KIND_RANK } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { SESSION_CARD_QUIET_AFTER_MS } from '@kilocode/notifications/schemas';
import { SESSION_LIVE_COMMAND_LIMIT } from '@kilocode/session-ingest-contracts';

import { i18n } from '@/i18n';
import { glanceableDigits, glanceableGroupSeparator } from '@/lib/glanceable/count-format';
import { LAUNCHER_SESSION_URL_PREFIX } from '@/lib/launcher-surfaces';
import {
  GLANCEABLE_STATUS_COPY_KEY,
  glanceableStatusLabelKey,
} from '@/lib/glanceable/presentation';
import { formatPrefixedMoney } from '@/lib/format';
import { localeOrEnglish, numberFormat } from '@/lib/intl-cache';

import HOME_WIDGET_CONTRACT from '../../plugins/home-widget-contract.json';
import { GLANCEABLE_APPROVE_TARGET } from './approve-target';

/**
 * Translated copy for the stringified `'widget'` layouts.
 *
 * The widget extension is a separate process that re-evaluates the layout
 * source, so a layout cannot call i18n. The widget families read their copy
 * from the timeline props, but the Live Activity cannot: the notifications
 * Worker pushes the same raw content state and knows no locale, so a
 * background push would draw English on a localized device. The copy is
 * therefore baked into the layout source at registration.
 */

/**
 * The token the `'widget'` layouts carry until `withGlanceableCopy` resolves
 * it. Each layout repeats this literal inline rather than importing it: the
 * widget transform stringifies the layout source, so an imported binding would
 * be an undefined global in the widget process. `layout-copy.test.ts` keeps
 * the copies equal.
 */
export const COPY_PLACEHOLDER = '__KILO_GLANCEABLE_COPY__';

/**
 * Every layout string in the active language, plus the language tag itself.
 *
 * The tag is not copy: the widget process takes its locale from the device
 * language, so a user who overrides the app language would otherwise read
 * translated labels beside a relative wait ("28 min") formatted in the device
 * language. The layouts feed the tag to SwiftUI's `locale` environment value
 * so the whole surface speaks one language.
 *
 * The tag is the underscore form, because `@expo/ui`'s `locale` modifier
 * applies the value only when `Locale.availableIdentifiers` contains it, and
 * that list spells a script or region subtag with an underscore. `zh-Hans`,
 * `zh-Hant` and `pt-BR` failed the check and silently left the wait in the
 * device language, which is the one thing this tag exists to prevent. A
 * numbering-system extension (`ar-u-nu-latn`) fails the same check, so the
 * counts stay in Western digits beside an Arabic-Indic wait; formatting the
 * wait in JS instead would freeze it, because a pushed content state carries
 * only the timestamp.
 *
 * The slot names are the layouts' own field names, and the status slots match
 * `GlanceableAgentsSnapshot['status']` so a layout can index this by status.
 */
export function glanceableLayoutCopy() {
  return {
    waiting: i18n.t(GLANCEABLE_STATUS_COPY_KEY.waiting),
    empty: i18n.t(GLANCEABLE_STATUS_COPY_KEY.empty),
    stale: i18n.t(GLANCEABLE_STATUS_COPY_KEY.stale),
    expired: i18n.t(GLANCEABLE_STATUS_COPY_KEY.expired),
    signed_out: i18n.t(GLANCEABLE_STATUS_COPY_KEY.signed_out),
    privacy: i18n.t(GLANCEABLE_STATUS_COPY_KEY.privacy),
    needsInput: i18n.t(glanceableStatusLabelKey('needsInput')),
    running: i18n.t(glanceableStatusLabelKey('running')),
    scheduled: i18n.t(glanceableStatusLabelKey('scheduled')),
    idle: i18n.t(glanceableStatusLabelKey('idle')),
    // The stringified Live Activity layout cannot import the shared ranking, so
    // the canonical order is baked beside its labels.
    statusRank: GLANCEABLE_STATUS_KIND_RANK.join(','),
    // The session card's idle label and its Open control.
    finished: i18n.t('glanceable.finished'),
    open: i18n.t('glanceable.openSession'),
    openAgents: i18n.t('glanceable.openAgents'),
    // The Live Activity's button and the widget's in-place actions all read
    // `common.approve`: the permission card, the wrist control, and the widget
    // button name the same action, and `check:i18n` forbids a second key with the
    // same copy. The action copy is baked, not pushed through props: a card
    // started by a server push carries no copy at all.
    approve: i18n.t('common.approve'),
    approveTarget: GLANCEABLE_APPROVE_TARGET,
    newAgent: i18n.t('glanceable.newAgent'),
    checked: i18n.t('glanceable.checked'),
    lastKnown: i18n.t('glanceable.lastKnown'),
    awaitingUpdate: i18n.t('glanceable.awaitingUpdate'),
    nextRun: i18n.t('glanceable.nextRun'),
    // The overdue twin of `nextRun`: the clock time the wake was supposed to
    // happen, shown after the retry window closes.
    wasDue: i18n.t('glanceable.wasDue'),
    agent: i18n.t('common.agent'),
    // The Home tile's empty state reads the key the Android Home widget and the
    // in-app Home card read, so an empty account is worded the same everywhere.
    homeEmpty: i18n.t('home.noLiveSessions'),
    waitingForYou: i18n.t('glanceable.waitingForYou'),
    permissionRequired: i18n.t('agentChat.permissionCard.title'),
    answerNeeded: i18n.t('glanceable.answerNeeded'),
    waitingToRetry: i18n.t('glanceable.waitingToRetry'),
    // Home widget slots added with the redesign; the Live Activity reads none of them.
    // The session card's step, plan, outcome and failure copy.
    editing: i18n.t('glanceable.step.editing'),
    reading: i18n.t('glanceable.step.reading'),
    stepRunning: i18n.t('glanceable.step.running'),
    searching: i18n.t('glanceable.step.searching'),
    thinking: i18n.t('glanceable.step.thinking'),
    planProgress: i18n.t('glanceable.planProgress'),
    filesChanged: i18n.t('glanceable.filesChanged'),
    finishedIn: i18n.t('glanceable.finishedIn'),
    minute: i18n.t('common.durationMinuteShort'),
    hour: i18n.t('common.durationHourShort'),
    noActivity: i18n.t('glanceable.noActivityFor'),
    prOpened: i18n.t('glanceable.prOpened'),
    failed: i18n.t('common.failed'),
    failureProvider: i18n.t('glanceable.failure.provider'),
    failureTool: i18n.t('glanceable.failure.tool'),
    failureCancelled: i18n.t('glanceable.failure.cancelled'),
    failureOther: i18n.t('glanceable.failure.other'),
    permissionWants: i18n.t('glanceable.permissionWants'),
    approving: i18n.t('glanceable.approving'),
    couldNotApprove: i18n.t('glanceable.couldNotApprove'),
    approveFailed: i18n.t('glanceable.approveFailed'),
    recent: i18n.t('common.recent'),
    nextScheduled: i18n.t('glanceable.nextScheduled'),
    group: glanceableGroupSeparator(),
    ...glanceableCostFormat(),
    locale: resolveGlanceableLocale(i18n.language),
    digits: glanceableDigits(),
    sessionUrlPrefix: LAUNCHER_SESSION_URL_PREFIX,
    // Press-marker wire keys and actions come from the shared widget contract so
    // the stringified layout, JS sweep, and Swift refresh cannot drift apart.
    widgetPressActionKey: HOME_WIDGET_CONTRACT.press.keys.action,
    widgetPressApprovalKey: HOME_WIDGET_CONTRACT.press.keys.approval,
    widgetPressActionAtKey: HOME_WIDGET_CONTRACT.press.keys.at,
    widgetApproveAction: HOME_WIDGET_CONTRACT.press.actions.approve,
    widgetNewAgentAction: HOME_WIDGET_CONTRACT.press.actions.newAgent,
    quietAfterMs: SESSION_CARD_QUIET_AFTER_MS,
    // The longest permission command a card can show without truncation; the
    // stringified layout cannot import the shared constant.
    permissionCommandLimit: SESSION_LIVE_COMMAND_LIMIT,
  };
}

/**
 * The SwiftUI locale tag for an app language, in the underscore form the
 * `@expo/ui` locale modifier accepts (see the note on `glanceableLayoutCopy`).
 * The mapping comes from `intl-cache` so the widget and the app's formatters
 * resolve a bare tag to the same script and region.
 */
export function resolveGlanceableLocale(language: string): string {
  return localeOrEnglish(language).replaceAll('-', '_');
}

/** A sample amount whose localized number part the cost template replaces. */
const COST_SAMPLE = 1.25;

/**
 * The session cost format in the active language, for the widget process,
 * which has no formatter: the text the app's cost formatter puts around the
 * amount ("$#"), with `#` where the number goes, and the decimal separator.
 * The template comes from the app's prefixed cost formatter, so the symbol
 * leads the number in every language, matching the cost label the app shows
 * everywhere else. Empty slots mean the template could not be read, and the
 * layout falls back to "$#" and ".".
 */
type GlanceableCostFormat = { costTemplate: string; costDecimal: string };

function glanceableCostFormat(): GlanceableCostFormat {
  const sample = formatPrefixedMoney(COST_SAMPLE, i18n.language);
  const amount = numberFormat(i18n.language, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    useGrouping: false,
  }).format(COST_SAMPLE);
  const at = sample.indexOf(amount);
  if (at === -1 || amount.length !== 4) {
    return { costTemplate: '', costDecimal: '' };
  }
  return {
    costTemplate: `${sample.slice(0, at)}#${sample.slice(at + amount.length)}`,
    costDecimal: amount.slice(1, 2),
  };
}

/**
 * Resolve the copy placeholder inside a stringified `'widget'` layout.
 *
 * This is a two-representation boundary: Babel's
 * widget plugin replaces a `'widget'` function with a template literal of its
 * source, so the layout is a string in the app while a unit test (which runs
 * no widget transform) still holds the real function. Only the string form
 * carries a placeholder to patch. The replacement includes the surrounding
 * quotes, so `JSON.stringify` produces a correctly escaped source literal for
 * copy that contains an apostrophe.
 */
export function withGlanceableCopy<T>(layout: T): T {
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- the two representations are the contract; see above
  if (typeof layout !== 'string') {
    return layout;
  }
  const source = JSON.stringify(JSON.stringify(glanceableLayoutCopy()));
  const patched = layout.split(`'${COPY_PLACEHOLDER}'`).join(source);
  // eslint-disable-next-line anti-slop/no-chained-type-assertions -- the layout source IS the component to expo-widgets
  return patched as unknown as T;
}
