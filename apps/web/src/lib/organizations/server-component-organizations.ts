import 'server-only';
import { cache } from 'react';
import { getUserOrganizationsWithSeats } from '@kilocode/web-shared/lib/organizations/organizations';
import type { UserOrganizationWithSeats } from '@kilocode/web-shared/lib/organizations/organization-types';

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
