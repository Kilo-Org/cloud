import 'server-only';
import { cache } from 'react';
import {
  getUserOrganizationsForSidebar,
  getUserOrganizationsWithSeats,
} from '@kilocode/web-shared/lib/organizations/organizations';
import type {
  SidebarOrganization,
  UserOrganizationWithSeats,
} from '@kilocode/web-shared/lib/organizations/organization-types';

/**
 * Request-scoped organization read shared by server components and the
 * organizations router. React.cache scopes the result to one server render, so
 * layout prefetching and page reads reuse one query while separate requests and
 * non-render tRPC calls still read fresh data.
 */
export const getRequestUserOrganizationsWithSeats = cache(
  async (userId: string): Promise<UserOrganizationWithSeats[]> =>
    getUserOrganizationsWithSeats(userId)
);

/**
 * Request-scoped lean sidebar memberships shared by the app-shell prefetch and
 * pages that need the same membership list. React.cache keeps the lookup within
 * one server render while non-render tRPC calls still read fresh data.
 */
export const getRequestUserOrganizationsForSidebar = cache(
  async (
    userId: string
  ): Promise<Array<Pick<SidebarOrganization, 'organizationId' | 'organizationName' | 'role'>>> =>
    getUserOrganizationsForSidebar(userId)
);
