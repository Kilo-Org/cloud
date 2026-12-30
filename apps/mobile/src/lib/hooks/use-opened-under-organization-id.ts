import { useRef } from 'react';

import { useOrganization } from '@/lib/organization-context';

/**
 * The active organization when the selection first loaded; later switches do not
 * overwrite it. Resolved once, so the switch that makes it stale is the one that
 * happened after it appeared.
 */
export function useOpenedUnderOrganizationId(): string | null | undefined {
  const { organizationId, isLoaded } = useOrganization();
  const openedRef = useRef<string | null | undefined>(undefined);
  if (openedRef.current === undefined && isLoaded) {
    openedRef.current = organizationId;
  }
  return openedRef.current;
}
