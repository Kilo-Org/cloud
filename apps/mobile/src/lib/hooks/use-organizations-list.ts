import { useQuery } from '@tanstack/react-query';

import { useAuth } from '@/lib/auth/auth-context';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

/**
 * The current user's memberships. `trpc.organizations.list` requires auth (not
 * an active org selection), so it's gated on the token rather than on
 * `organizationId` — mirrors profile-screen's `orgs` query.
 *
 * One cache entry serves every consumer: role resolution, the boundary and the
 * organization provider's default-organization resolution all observe this
 * same query, so no consumer refetches a list another already has.
 *
 * This hook lives in its own module because the organization provider resolves
 * its default from this list, and the provider module is imported by
 * `use-organization-queries` (`useOrganization`); keeping the hook here lets
 * the provider read the list without importing that module back, which would
 * be a module cycle.
 *
 * A consumer that must stay off for its own scope passes `enabled: false`. The
 * token gate and the offline settle stay here, so every observer of the one
 * cache entry uses the same options — the query's own options are
 * last-writer-wins across observers.
 *
 * Every observer of this key must come through this hook. One built with
 * defaulted options replaces the entry's options while it is mounted, which
 * drops the offline settle for every other consumer and leaves their reads
 * paused with no data.
 */
export function useOrganizationsList(options: { enabled?: boolean } = {}) {
  const trpc = useTRPC();
  const { token, utsUserId } = useAuth();
  return useQuery({
    ...trpc.organizations.list.queryOptions(),
    enabled: (token != null || utsUserId != null) && (options.enabled ?? true),
    // The boundary waits on this first read; a paused one keeps it from
    // reaching its offline/error branch.
    ...SETTLE_WHILE_OFFLINE,
  });
}
