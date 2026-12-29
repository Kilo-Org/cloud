import { resolveOrganizationLocalSessionSyncPolicy } from '@kilocode/app-shared/organizations';

import { i18n } from '@/i18n';

/**
 * Reads the stored local session sync value for display. An unrecognized value
 * fails closed in session-sync with a retryable error rather than a clean deny,
 * so it stays `unreadable` instead of rendering as a normal off switch.
 */
export function readLocalSessionSyncPolicy(value: unknown) {
  const policy = resolveOrganizationLocalSessionSyncPolicy(value);
  if (policy === null) {
    return { kind: 'unreadable' as const };
  }
  return { kind: policy };
}

/**
 * Who may change the policy: owners and admins unless the organization's trial
 * has expired; every other reader sees read-only copy with no mutation
 * controls.
 */
export function localSessionSyncAccess(params: {
  canManage: boolean;
  isTrialExpiredForEnforcement: boolean;
}): 'editable' | 'readonly' | 'trial-locked' {
  if (!params.canManage) {
    return 'readonly';
  }
  return params.isTrialExpiredForEnforcement ? 'trial-locked' : 'editable';
}

/**
 * The explanation shown while the stored value is unreadable. Only an editable
 * owner or admin is told to choose a policy below; read-only members and
 * trial-locked admins are not pointed at repair controls they do not have.
 */
export function unreadableLocalSessionSyncGuidance(
  access: ReturnType<typeof localSessionSyncAccess>
): string {
  if (access === 'editable') {
    return i18n.t('organizationLocalSessionSync.unreadableEditable');
  }
  if (access === 'readonly') {
    return i18n.t('organizationLocalSessionSync.unreadableReadonly');
  }
  return i18n.t('organizationLocalSessionSync.unreadableTrialLocked');
}
