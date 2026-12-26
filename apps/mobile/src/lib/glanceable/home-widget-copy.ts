import { i18n } from '@/i18n';
import { glanceableDigits, glanceableGroupSeparator } from '@/lib/glanceable/count-format';
import { glanceableStatusLabelKey } from '@/lib/glanceable/presentation';

/** Both native renderers and the background provider use the same translated labels. */
export function getHomeWidgetCopy() {
  return {
    needsInput: i18n.t(glanceableStatusLabelKey('needsInput')),
    running: i18n.t(glanceableStatusLabelKey('running')),
    scheduled: i18n.t(glanceableStatusLabelKey('scheduled')),
    idle: i18n.t(glanceableStatusLabelKey('idle')),
    waiting: i18n.t('glanceable.waiting'),
    empty: i18n.t('home.noLiveSessions'),
    signed_out: i18n.t('glanceable.signedOut'),
    privacy: i18n.t('glanceable.privacy'),
    stale: i18n.t('glanceable.stale'),
    checked: i18n.t('glanceable.checked'),
    lastKnown: i18n.t('glanceable.lastKnown'),
    awaitingUpdate: i18n.t('glanceable.awaitingUpdate'),
    nextRun: i18n.t('glanceable.nextRun'),
    wasDue: i18n.t('glanceable.wasDue'),
    agent: i18n.t('common.agent'),
    waitingForYou: i18n.t('glanceable.waitingForYou'),
    nextScheduled: i18n.t('glanceable.nextScheduled'),
    permissionRequired: i18n.t('agentChat.permissionCard.title'),
    answerNeeded: i18n.t('glanceable.answerNeeded'),
    waitingToRetry: i18n.t('glanceable.waitingToRetry'),
    approving: i18n.t('glanceable.approving'),
    couldNotApprove: i18n.t('glanceable.couldNotApprove'),
    approve: i18n.t('common.approve'),
    newAgent: i18n.t('glanceable.newAgent'),
    openAgents: i18n.t('glanceable.openAgents'),
    expired: i18n.t('glanceable.expired'),
    // The Home presentation's `unavailable` status draws and speaks the
    // privacy copy, the mapping the Android Home copy already uses.
    unavailable: i18n.t('glanceable.privacy'),
    listJoiner: i18n.t('common.listJoiner'),
    digits: glanceableDigits(),
    group: glanceableGroupSeparator(),
    locale: i18n.language,
  };
}
