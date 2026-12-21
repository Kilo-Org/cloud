import type * as Moderation from '@kilocode/app-shared/moderation';

import { i18n } from '@/i18n';

/** Label keys shared by the receipt screen and the reader's report list. */
export const TRIAGE_KEYS = {
  received: 'profile.reportReceipt.triageReceived',
  open: 'profile.reportReceipt.triageOpen',
  actioned: 'profile.reportReceipt.triageActioned',
  rejected: 'profile.reportReceipt.triageRejected',
} satisfies Record<Moderation.ModerationTriageStatus, string>;

export const APPEAL_KEYS = {
  none: 'profile.reportReceipt.appealNone',
  submitted: 'profile.reportReceipt.appealSubmitted',
  accepted: 'profile.reportReceipt.appealAccepted',
  rejected: 'profile.reportReceipt.appealRejected',
} satisfies Record<Moderation.ModerationAppealStatus, string>;

/** What the report was filed against, as the server names it. */
export const TARGET_KEYS = {
  message: 'profile.reportReceipt.targetMessage',
  comment: 'profile.reportReceipt.targetComment',
  user: 'profile.reportReceipt.targetUser',
} satisfies Record<Moderation.ModerationTargetKind, string>;

/** Why the reader says they reported it, as the server names it. */
export const REASON_KEYS = {
  harmful: 'profile.reportReceipt.reasonHarmful',
  illegal: 'profile.reportReceipt.reasonIllegal',
  harassment: 'profile.reportReceipt.reasonHarassment',
  spam: 'profile.reportReceipt.reasonSpam',
  other: 'profile.reportReceipt.reasonOther',
} satisfies Record<Moderation.ModerationReason, string>;

/** Translates a known server status; unknown values show as sent. */
export function statusLabel(dictionary: Readonly<Record<string, string>>, status: string): string {
  const key = dictionary[status];
  return key === undefined ? status : i18n.t(key);
}
