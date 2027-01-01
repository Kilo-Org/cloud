import { usePathname } from 'next/navigation';
import { useMemo } from 'react';
import { extractOrganizationIdFromPathname } from '@/lib/organizations/organization-pathname';

/**
 * Hook to extract organization ID from the current URL pathname.
 * Returns null if not viewing an organization page.
 *
 * Uses useMemo (not useEffect) so the org ID is available on the first render,
 * avoiding a flash of "Personal Workspace" before the org name appears.
 */
export function useUrlOrganizationId(): string | null {
  const pathname = usePathname();
  return useMemo(() => extractOrganizationIdFromPathname(pathname), [pathname]);
}
