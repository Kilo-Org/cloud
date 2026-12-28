import { type TFunction } from 'i18next';

import { SSH_ERROR_POLICY } from '../error-policy';

type FileErrorKey =
  | 'ssh.files.errors.network'
  | 'ssh.files.errors.permission'
  | 'ssh.files.errors.notFound'
  | 'ssh.files.errors.local'
  | 'ssh.files.errors.cancelled'
  | 'modelChat.catalog.fit.tooLarge';

/** The code of a preview that was stopped because the file passes the preview limit. */
export const PREVIEW_TOO_LARGE = 'TooLarge';

/**
 * A transfer failure, in the person's words. The core names the category; the
 * copy says what that category means for this file rather than quoting it.
 */
const ERROR_KEY = new Map<string, FileErrorKey>([
  ['Network', 'ssh.files.errors.network'],
  ['Timeout', 'ssh.files.errors.network'],
  ['ChannelClosed', 'ssh.files.errors.network'],
  ['Protocol', 'ssh.files.errors.network'],
  ['PermissionDenied', 'ssh.files.errors.permission'],
  ['NotFound', 'ssh.files.errors.notFound'],
  ['LocalIo', 'ssh.files.errors.local'],
  ['Cancelled', 'ssh.files.errors.cancelled'],
  // The catalogs have one plain "Too large", and it says what happened here.
  [PREVIEW_TOO_LARGE, 'modelChat.catalog.fit.tooLarge'],
]);

export function transferErrorMessage(t: TFunction, code: string | null): string {
  if (code === 'OutputLimit') {
    return t(SSH_ERROR_POLICY.OutputLimit.key);
  }
  const key = code === null ? undefined : ERROR_KEY.get(code);
  return t(key ?? 'ssh.files.errors.other');
}

/** A listener's failure, worded for a port forward rather than a file. */
export function forwardErrorMessage(t: TFunction, code: string | null): string {
  if (code === 'OutputLimit') {
    return t(SSH_ERROR_POLICY.OutputLimit.key);
  }
  if (code === 'PermissionDenied') {
    return t('ssh.forwards.errors.portUnavailable');
  }
  if (code === 'Network' || code === 'Timeout' || code === 'ChannelClosed') {
    return t('ssh.session.reason.disconnected');
  }
  return t('ssh.forwards.errors.other');
}
