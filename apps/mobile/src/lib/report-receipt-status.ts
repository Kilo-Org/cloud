import {
  MODERATION_APPEAL_STATUS,
  MODERATION_TRIAGE_STATUS,
  type ModerationAppealStatus,
  type ModerationTriageStatus,
} from '@kilocode/app-shared/moderation';

import { i18n } from '@/i18n';

/**
 * The words a receipt uses: the triage status, appeal status, reported item and
 * reason for report the server reports, each under the key it is shown by. The
 * receipt screen and the list of the reader's own reports share it, so one
 * status reads the same on both.
 */
export const TRIAGE_KEYS = {
  [MODERATION_TRIAGE_STATUS.received]: 'profile.reportReceipt.triageReceived',
  [MODERATION_TRIAGE_STATUS.open]: 'profile.reportReceipt.triageOpen',
  [MODERATION_TRIAGE_STATUS.actioned]: 'profile.reportReceipt.triageActioned',
  [MODERATION_TRIAGE_STATUS.rejected]: 'profile.reportReceipt.triageRejected',
} satisfies Record<ModerationTriageStatus, string>;

export const APPEAL_KEYS = {
  [MODERATION_APPEAL_STATUS.none]: 'profile.reportReceipt.appealNone',
  [MODERATION_APPEAL_STATUS.submitted]: 'profile.reportReceipt.appealSubmitted',
  [MODERATION_APPEAL_STATUS.accepted]: 'profile.reportReceipt.appealAccepted',
  [MODERATION_APPEAL_STATUS.rejected]: 'profile.reportReceipt.appealRejected',
} satisfies Record<ModerationAppealStatus, string>;

/** What the report was filed against, as the server names it. */
export const TARGET_KEYS = {
  message: 'profile.reportReceipt.targetMessage',
  comment: 'profile.reportReceipt.targetComment',
  user: 'profile.reportReceipt.targetUser',
} as const;

/** Why the reader says they reported it, as the server names it. */
export const REASON_KEYS = {
  harmful: 'profile.reportReceipt.reasonHarmful',
  illegal: 'profile.reportReceipt.reasonIllegal',
  harassment: 'profile.reportReceipt.reasonHarassment',
  spam: 'profile.reportReceipt.reasonSpam',
  other: 'profile.reportReceipt.reasonOther',
} as const;

/**
 * Translates a status the server reports, through the key its dictionary holds.
 * An unrecognised status is shown as the server sent it, so a status added on the
 * server is readable rather than blank.
 */
export function statusLabel(dictionary: Readonly<Record<string, string>>, status: string): string {
  const key = dictionary[status];
  return key === undefined ? status : i18n.t(key);
}
