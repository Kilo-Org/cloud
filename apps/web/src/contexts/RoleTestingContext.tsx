'use client';

import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { useOrganizationWithMembers } from '@/app/api/organizations/hooks';
import { useUrlOrganizationId } from '@/hooks/useUrlOrganizationId';
import type { ReactNode } from 'react';
import { createContext, useCallback, useContext, useEffect, useState } from 'react';

type AssumedRole = OrganizationRole | 'KILO ADMIN';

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
  const { isAdmin } = useBrowserViewer();
  const organizationId = useUrlOrganizationId();
  const { data: organization } = useOrganizationWithMembers(organizationId ?? '', {
    enabled: isAdmin && organizationId !== null,
  });

  const [assumedRoleState, setAssumedRoleState] = useState<ScopedAssumedRole | null>(null);
  const [showRoleDropdown, setShowRoleDropdown] = useState(true);

  // Derive the caller's real role from the query cache for the active URL org.
  const originalRole = organizationId !== null ? (organization?.callerRole ?? null) : null;

  // Scope the role-testing override to the organization it was set for. This
  // guarantees a stale override is never applied to a different organization.
  const assumedRole =
    isAdmin &&
    organizationId !== null &&
    assumedRoleState !== null &&
    assumedRoleState.organizationId === organizationId
      ? assumedRoleState.role
      : null;

  const setAssumedRole = useCallback(
    (role: AssumedRole | null) => {
      if (!isAdmin || role === null || organizationId === null) {
        setAssumedRoleState(null);
        return;
      }
      setAssumedRoleState({ organizationId, role });
    },
    [isAdmin, organizationId]
  );

  // Drop the stored override when leaving the organization or losing admin
  // status so returning later cannot resurrect it.
  useEffect(() => {
    if (!isAdmin || organizationId === null) {
      setAssumedRoleState(null);
      return;
    }
    setAssumedRoleState(current =>
      current !== null && current.organizationId !== organizationId ? null : current
    );
  }, [isAdmin, organizationId]);

  const isRoleTestingActive = isAdmin && assumedRole !== null;

  return (
    <RoleTestingContext.Provider
      value={{
        assumedRole,
        originalRole,
        setAssumedRole,
        isRoleTestingActive,
        showRoleDropdown,
        setShowRoleDropdown,
      }}
    >
      {children}
    </RoleTestingContext.Provider>
  );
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
