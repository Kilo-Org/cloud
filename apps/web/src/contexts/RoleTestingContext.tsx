'use client';

import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { useOrganizationWithMembers } from '@/app/api/organizations/hooks';
import { useUrlOrganizationId } from '@/hooks/useUrlOrganizationId';
import type { ReactNode } from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export type AssumedRole = OrganizationRole | 'KILO ADMIN';

type RoleTestingContextType = {
  assumedRole: AssumedRole | null;
  originalRole: OrganizationRole | null;
  setAssumedRole: (role: AssumedRole | null) => void;
  isRoleTestingActive: boolean;
  showRoleDropdown: boolean;
  setShowRoleDropdown: (show: boolean) => void;
};

type ScopedAssumedRole = {
  organizationId: string;
  role: AssumedRole;
};

const RoleTestingContext = createContext<RoleTestingContextType | undefined>(undefined);

type RoleTestingProviderProps = {
  children: ReactNode;
};

export function RoleTestingProvider({ children }: RoleTestingProviderProps) {
  const viewer = useBrowserViewer();
  const { isAdmin } = viewer;
  const organizationId = useUrlOrganizationId();
  const { data: organization } = useOrganizationWithMembers(organizationId ?? '', {
    enabled: isAdmin && organizationId !== null,
  });

  const [assumedRoleState, setAssumedRoleState] = useState<ScopedAssumedRole | null>(null);
  const [showRoleDropdown, setShowRoleDropdown] = useState(true);

  // While the viewer read is waiting or unavailable (for example during a
  // stale-session revalidation), it names no identity and is not evidence of
  // losing admin status. Only a settled viewer confirms a non-admin or
  // signed-out session.
  const viewerSettledNonAdmin =
    viewer.status === 'unauthenticated' ||
    (viewer.status === 'authenticated' && !viewer.identityPending && !viewer.isAdmin);
  const canHoldRoleOverride = !viewerSettledNonAdmin;

  // Derive the caller's real role from the query cache for the active URL org.
  const originalRole = organizationId !== null ? (organization?.callerRole ?? null) : null;

  // Scope the role-testing override to the organization it was set for. This
  // guarantees a stale override is never applied to a different organization.
  const assumedRole =
    canHoldRoleOverride &&
    organizationId !== null &&
    assumedRoleState !== null &&
    assumedRoleState.organizationId === organizationId
      ? assumedRoleState.role
      : null;

  const setAssumedRole = useCallback(
    (role: AssumedRole | null) => {
      if (role === null || organizationId === null || viewerSettledNonAdmin) {
        setAssumedRoleState(null);
        return;
      }
      if (!isAdmin) return;
      setAssumedRoleState({ organizationId, role });
    },
    [isAdmin, organizationId, viewerSettledNonAdmin]
  );

  // Drop the stored override when leaving the organization or after a settled
  // viewer confirms admin status is gone, so returning later cannot resurrect it.
  useEffect(() => {
    if (viewerSettledNonAdmin || organizationId === null) {
      setAssumedRoleState(null);
      return;
    }
    setAssumedRoleState(current =>
      current !== null && current.organizationId !== organizationId ? null : current
    );
  }, [viewerSettledNonAdmin, organizationId]);

  const isRoleTestingActive = assumedRole !== null;

  const value = useMemo(
    () => ({
      assumedRole,
      originalRole,
      setAssumedRole,
      isRoleTestingActive,
      showRoleDropdown,
      setShowRoleDropdown,
    }),
    [
      assumedRole,
      originalRole,
      setAssumedRole,
      isRoleTestingActive,
      showRoleDropdown,
      setShowRoleDropdown,
    ]
  );

  return <RoleTestingContext.Provider value={value}>{children}</RoleTestingContext.Provider>;
}

export function useRoleTesting() {
  const context = useContext(RoleTestingContext);
  if (context === undefined) {
    throw new Error('useRoleTesting must be used within a RoleTestingProvider');
  }
  return context;
}

/**
 * Safe version of useRoleTesting that returns null/no-op values when outside the provider.
 * Use this in components that may be rendered outside the RoleTestingProvider.
 */
export function useRoleTestingSafe(): RoleTestingContextType {
  const context = useContext(RoleTestingContext);

  // Return a no-op version if outside the provider
  if (context === undefined) {
    return {
      assumedRole: null,
      originalRole: null,
      setAssumedRole: () => {},
      isRoleTestingActive: false,
      showRoleDropdown: false,
      setShowRoleDropdown: () => {},
    };
  }

  return context;
}
