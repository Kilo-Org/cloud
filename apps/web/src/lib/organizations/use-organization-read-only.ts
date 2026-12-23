'use client';

import { useOrganizationTrialStatus } from '@/app/api/organizations/hooks';
import { isStatusReadOnly } from '@kilocode/web-shared/lib/organizations/trial-utils';

/**
 * Hook to determine if organization is in read-only mode.
 * Soft expiry is UI-only; hard-expired unentitled mutations are enforced server-side.
 */
export function useOrganizationReadOnly(
  organizationId: string,
  options?: { enabled?: boolean }
): boolean {
  const status = useOrganizationTrialStatus(organizationId, options);

  if (status === 'loading' || status === 'error') {
    return false;
  }

  return isStatusReadOnly(status);
}
