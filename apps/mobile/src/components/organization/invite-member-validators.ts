import { InviteEmailSchema } from '@kilocode/app-shared/organizations';

import { i18n } from '@/i18n';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import { readTrpcErrorField } from '@/lib/trpc-error';

/** The reserve set for `FormField`'s `reserveErrorMessages`: every message the email rule can show. */
export function inviteEmailErrorMessages(): readonly [invalid: string] {
  return [i18n.t('organization.inviteMember.emailError')];
}

export function inviteEmailError(value: string): string | null {
  const [invalid] = inviteEmailErrorMessages();
  return InviteEmailSchema.safeParse(value.trim()).success ? null : invalid;
}

/** Where a failed invite belongs and what it says, both localized. */
export type InviteErrorCopy = Readonly<{
  field: 'email' | 'form';
  message: string;
}>;

/**
 * A rejected invite is never shown as the server wrote it: a schema rejection
 * carries a JSON array of zod issues (internal code, raw pattern, untranslated
 * message), not a sentence. The email field's own rule covers a malformed
 * address, so a validation rejection belongs on that field; a rejection the app
 * can name — a taken address, an outstanding invitation, a lapsed plan — gets
 * its own line; every other failure — transport, permission, an SSO-only join
 * rule — gets the generic line.
 *
 * `canManageBilling` picks the reader's copy for the one sentence that depends
 * on the role: the plan refusal offers the step to a reader who can take it and
 * names the owner who can to everyone else.
 */
export function inviteErrorCopy(error: unknown, canManageBilling = false): InviteErrorCopy {
  const known = knownServerErrorMessage(error, canManageBilling);
  if (known != null) {
    return { field: 'form', message: known };
  }
  const code = readTrpcErrorField(error, 'code');
  if (code === 'BAD_REQUEST') {
    return { field: 'email', message: i18n.t('organization.inviteMember.emailError') };
  }
  if (code === 'CONFLICT') {
    return { field: 'form', message: i18n.t('organization.inviteMember.alreadyInvited') };
  }
  return { field: 'form', message: i18n.t('organization.inviteMember.sendError') };
}
