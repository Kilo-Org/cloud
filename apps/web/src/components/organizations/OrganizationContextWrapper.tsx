'use client';

import { type ReactNode } from 'react';
import { OrganizationContextProvider } from './OrganizationContext';
import { useRoleTestingSafe } from '@/contexts/RoleTestingContext';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';

type AssumedRole = OrganizationRole | 'KILO ADMIN';

export type EffectiveOrganizationRole = {
  userRole: OrganizationRole;
  isKiloAdmin: boolean;
};

/**
 * Single source of truth for the organization role and platform-admin status
 * seen by organization pages and context consumers.
 */
export function resolveEffectiveOrganizationRole(
  role: OrganizationRole | null | undefined,
  assumedRole: AssumedRole | null,
  isAdmin: boolean
): EffectiveOrganizationRole {
  const userRole = assumedRole === 'KILO ADMIN' ? 'owner' : (assumedRole ?? role ?? 'member');
  // Any active role override simulates that role, including non-admin status.
  const isKiloAdmin = assumedRole !== null ? assumedRole === 'KILO ADMIN' : isAdmin;
  return { userRole, isKiloAdmin };
}

export function useEffectiveOrganizationRole(
  role?: OrganizationRole | null
): EffectiveOrganizationRole {
  const { assumedRole } = useRoleTestingSafe();
  const { isAdmin } = useBrowserViewer();
  return resolveEffectiveOrganizationRole(role, assumedRole, isAdmin);
}

type OrganizationContextWrapperProps = {
  role: OrganizationRole;
  children: ReactNode;
};

export function OrganizationAdminContextProvider({
  role,
  children,
}: OrganizationContextWrapperProps) {
  const { userRole, isKiloAdmin } = useEffectiveOrganizationRole(role);

  return (
    <OrganizationContextProvider value={{ userRole, isKiloAdmin }}>
      {children}
    </OrganizationContextProvider>
  );
}
