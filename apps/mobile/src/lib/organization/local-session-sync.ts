import { resolveOrganizationLocalSessionSyncPolicy } from '@kilocode/app-shared/organizations';

import { i18n } from '@/i18n';

export type LocalSessionSyncCardValues = {
  enabled: boolean;
  unreadable: boolean;
};

/**
 * Resolves the stored setting for display. An unrecognized value fails closed
 * in session-sync with a retryable 503 rather than a clean 403 deny, so flag it
 * explicitly instead of rendering a normal Off switch.
 */
export function localSessionSyncCardValues(value: unknown): LocalSessionSyncCardValues {
  const policy = resolveOrganizationLocalSessionSyncPolicy(value);
  if (policy === null) {
    return { enabled: false, unreadable: true };
  }
  return { enabled: policy === 'allow', unreadable: false };
}

export function unreadableLocalSessionSyncMessage(params: {
  readonly: boolean;
  isTrialReadOnly: boolean;
}): string {
  if (params.readonly) {
    return i18n.t('organization.localSessionSync.unreadableReadonly');
  }
  if (params.isTrialReadOnly) {
    return i18n.t('organization.localSessionSync.unreadableTrial');
  }
  return i18n.t('organization.localSessionSync.unreadableRepairable');
}
