import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { useOrganization } from '@/lib/organization-context';
import {
  hasRetentionBudget,
  stoppedAtRetentionBound,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/**
 * The current user's role in the active organization, resolved from the shared
 * membership list (`useOrganizationsList`).
 *
 * Pass `organizationIdOverride` to resolve role/membership against an explicit
 * org id (e.g. a deep-link `?org=` param) instead of the persisted selection.
 */
function useOrgRole(organizationIdOverride?: string) {
  const { organizationId: contextOrganizationId } = useOrganization();
  const organizationId = organizationIdOverride ?? contextOrganizationId;
  const { data: orgs, isLoading, isError, isFetching, isStale, refetch } = useOrganizationsList();
  const org = orgs?.find(entry => entry.organizationId === organizationId);
  return {
    organizationId,
    contextOrganizationId,
    role: org?.role,
    org,
    orgs,
    // Freshness of the shared list entry: a restored or expired entry still
    // paints, but its `parentOrganizationId` may predate an admin change.
    isListFresh: orgs != null && !isStale,
    isLoading,
    isError,
    isFetching,
    refetch,
  };
}

export type OrgListEntry = NonNullable<ReturnType<typeof useOrgRole>['org']>;
export type OrgRole = OrgListEntry['role'];

export const isMoneyRole = canManageOrganizationBilling;

/**
 * Reconciles the persisted org selection (SecureStore, read via
 * `useOrganization()`) against the loaded org list. `organizationId` alone
 * isn't enough to know a route is safe to render: it can be stale (the org
 * was deleted, or the user was removed from it) after the value round-trips
 * through storage, so screens must wait for both to settle and confirm the
 * selected id still resolves to a real membership before mounting forms or
 * firing mutations with it. Callers still check `organizationId`/`org` for
 * null themselves (rather than relying on a computed `isValid` flag) so
 * TypeScript narrows both to non-null after the guard.
 *
 * Optional `organizationIdOverride` replaces the context id end-to-end (list
 * lookup and returned `organizationId`) for deep-link visits.
 */
export function useOrgBoundary(organizationIdOverride?: string) {
  const { isLoaded } = useOrganization();
  const {
    organizationId,
    contextOrganizationId,
    role,
    org,
    orgs,
    isListFresh,
    isLoading,
    isError,
    isFetching,
    refetch,
  } = useOrgRole(organizationIdOverride);
  const isResolving = !isLoaded || isLoading;
  return {
    organizationId,
    contextOrganizationId,
    role,
    org,
    orgs,
    isListFresh,
    isResolving,
    isLoading,
    isError,
    isFetching,
    refetch,
  };
}

export function useOrgWithMembers(organizationId: string | null, enabled = true) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.withMembers.queryOptions(
      { organizationId: organizationId ?? '' },
      {
        enabled: enabled && organizationId != null,
        // A paused first read leaves the member list with no exit.
        ...SETTLE_WHILE_OFFLINE,
      }
    )
  );
}

/**
 * Reconciles the parent link reported by `organizations.list` with the one from
 * `organizations.withMembers`. The two payloads come from separate cache
 * entries, so the strictly newer `dataUpdatedAt` wins in both directions: a
 * fresher `null` overrides a stale parent id after the organization is
 * detached, and a fresher parent id overrides a stale `null` after it is moved
 * under a parent. Equal timestamps (including `0` when unknown) keep non-null
 * precedence so an ambiguous child organization never fires the parent-only
 * summary query. When membership has not reported a link, a `null` list link
 * stays unknown (`undefined`) so callers wait for confirmation; a non-null list
 * link still settles on its own.
 */
export type OrgParentLinkSnapshot = {
  parentLink: string | null | undefined;
  updatedAt: number;
};

export function resolveOrgParentLink(
  list: OrgParentLinkSnapshot,
  membership: OrgParentLinkSnapshot
): string | null | undefined {
  if (membership.parentLink === undefined) {
    return list.parentLink ?? undefined;
  }
  if (list.parentLink === undefined) {
    return membership.parentLink;
  }
  if (membership.updatedAt > list.updatedAt) {
    return membership.parentLink;
  }
  if (list.updatedAt > membership.updatedAt) {
    return list.parentLink;
  }
  return list.parentLink ?? membership.parentLink;
}

/**
 * Whether the organization is a child of another one, from the two payloads
 * that report the link, plus the membership query those callers also read.
 *
 * `organizations.list` carries the parent link, so a billing screen knows from
 * its first frame whether the organization has a Kilo Pass row instead of
 * adding one a request later and pushing the rows under it down. A device that
 * persisted the list before that field existed hydrates an entry without it,
 * and an entry written before an admin moved the organization under a parent
 * still says `null`, so the membership payload fills the gap in both
 * directions. Each payload's `dataUpdatedAt` decides which link is fresher, so
 * a detached organization's newer `null` is not overridden by a stale parent id
 * from the other cache entry. A `null` confirms a top-level organization only
 * from the fresher payload; when membership has not answered yet, the list's
 * own `null` leaves the link unknown until membership answers.
 */
export function useOrgParentLink(
  organizationId: string | null,
  listParentLink: string | null | undefined,
  enabled = true
) {
  const membership = useOrgWithMembers(organizationId, enabled);
  const list = useOrganizationsList();
  const parentLink = resolveOrgParentLink(
    { parentLink: listParentLink, updatedAt: list.dataUpdatedAt },
    { parentLink: membership.data?.parent_organization_id, updatedAt: membership.dataUpdatedAt }
  );
  // No membership payload behind a failed fetch: the payload that would settle
  // anything waiting on it will not arrive on its own. The read settles while
  // offline too (`SETTLE_WHILE_OFFLINE`), so `isPaused` is no longer the pause
  // signal it was; an offline confirmed device reads the failure here.
  const membershipUnavailable = membership.data == null && membership.isError;
  return { membership, parentLink, membershipUnavailable };
}

export type OrgWithMembers = NonNullable<ReturnType<typeof useOrgWithMembers>['data']>;
export type OrgMember = OrgWithMembers['members'][number];
export type ActiveOrgMember = Extract<OrgMember, { status: 'active' }>;
export type InvitedOrgMember = Extract<OrgMember, { status: 'invited' }>;

export function isActiveOrgMember(member: OrgMember): member is ActiveOrgMember {
  return member.status === 'active';
}

export function isInvitedOrgMember(member: OrgMember): member is InvitedOrgMember {
  return member.status === 'invited';
}

/**
 * Parent organization's Kilo Pass for Orgs summary. The API is restricted to
 * the parent agreement owner (`organizationParentBillingProcedure` rejects
 * child orgs and non-billing roles), so `enabled` must only be true when the
 * user has a billing-capable role AND no payload reports a parent id. Callers
 * with a fresh `organizations.list` entry can trust its `null`
 * `parentOrganizationId` and fire in parallel with the other billing reads;
 * callers relying on a persisted or legacy list entry must wait for the
 * membership payload to confirm the organization is top-level. A child
 * organization — from either payload — and one whose parent link is still
 * unknown must never fire this query.
 */
export function useOrgKiloPassSummary(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.kiloPass.summary.queryOptions(
      { organizationId: organizationId ?? '' },
      {
        enabled: enabled && organizationId != null,
        // A paused first read leaves the summary row with no exit.
        ...SETTLE_WHILE_OFFLINE,
      }
    )
  );
}

/**
 * Parent organization's Kilo Pass for Orgs detail. The API is restricted to
 * the parent agreement owner (`organizationParentBillingProcedure` rejects
 * child orgs and non-billing roles), so `enabled` must only be true when the
 * user has a billing-capable role AND no payload reports a parent id.
 */
export function useOrgKiloPassDetail(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.kiloPass.detail.queryOptions(
      { organizationId: organizationId ?? '' },
      {
        enabled: enabled && organizationId != null,
        // A paused first read leaves the detail screen with no exit.
        ...SETTLE_WHILE_OFFLINE,
      }
    )
  );
}

export function useOrgUsageStats(organizationId: string | null) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.usageStats.queryOptions(
      { organizationId: organizationId ?? '' },
      {
        enabled: organizationId != null,
        // A paused first read leaves the usage rows with no exit.
        ...SETTLE_WHILE_OFFLINE,
      }
    )
  );
}

export type CreditTransaction =
  RouterOutputs['organizations']['creditTransactionsPage']['entries'][number];

/**
 * Build the credit-transactions infinite-query options. Kept as a pure builder
 * so the retention bound and the cursor passthrough are testable without
 * mounting the hook.
 *
 * Both org lists order `created_at desc`, so page one holds the newest entries
 * and each screen renders every retained page as one flattened list. Reaching
 * the shared retention bound by refusing the next page (rather than letting
 * React Query's `maxPages` trim drop index 0) keeps the newest rows on screen;
 * see `hasRetentionBudget`.
 */
export function buildOrgCreditTransactionsPageQueryOptions(
  trpc: ReturnType<typeof useTRPC>,
  organizationId: string | null,
  enabled = true
) {
  return withInfiniteRetention(
    trpc.organizations.creditTransactionsPage.infiniteQueryOptions(
      { organizationId: organizationId ?? '' },
      {
        enabled: organizationId != null && enabled,
        getNextPageParam: (lastPage, pages) =>
          lastPage.hasMore && hasRetentionBudget(pages.length)
            ? (lastPage.nextCursor ?? undefined)
            : undefined,
        // A paused first page leaves the skeleton rows with no exit.
        ...SETTLE_WHILE_OFFLINE,
      }
    )
  );
}

/**
 * Cursor-paginated credit transactions for an organization. Mirrors the legacy
 * `useOrgCreditTransactions` surface (flat `entries`) but pages through
 * `organizations.creditTransactionsPage` with `useInfiniteQuery` so the screen
 * can offer \"Load more\" instead of scanning every row at once.
 */
export function useOrgCreditTransactionsPage(organizationId: string | null, enabled = true) {
  const trpc = useTRPC();
  const query = useInfiniteQuery(
    buildOrgCreditTransactionsPageQueryOptions(trpc, organizationId, enabled)
  );

  const pages = query.data?.pages;
  const entries = useMemo(() => (pages ?? []).flatMap(page => page.entries), [pages]);
  // `hasNextPage` folds the builder's refusal bound into the server's last-page
  // `hasMore`, so the "Load more" control hides at the retention bound.
  const hasMore = query.hasNextPage;
  // The hidden "Load more" alone cannot say whether the list ended or was cut
  // by the bound; the last page's own `hasMore` answers it.
  const isRetentionLimited = stoppedAtRetentionBound(
    pages?.length ?? 0,
    pages?.at(-1)?.hasMore === true
  );

  return { query, entries, hasMore, isRetentionLimited };
}

/**
 * Build the invoices infinite-query options. Kept as a pure builder so the
 * retention bound, the fixed `period: 'year'` input, and the cursor
 * passthrough are testable without mounting the hook.
 *
 * The first page waits on the screen's loading branch, so a read that never
 * settles would leave its skeleton rows with no exit.
 */
export function buildOrgInvoicesPageQueryOptions(
  trpc: ReturnType<typeof useTRPC>,
  organizationId: string | null
) {
  return withInfiniteRetention(
    trpc.organizations.invoicesPage.infiniteQueryOptions(
      { organizationId: organizationId ?? '', period: 'year' },
      {
        enabled: organizationId != null,
        getNextPageParam: (lastPage, pages) =>
          lastPage.hasMore && hasRetentionBudget(pages.length)
            ? (lastPage.nextCursor ?? undefined)
            : undefined,
        ...SETTLE_WHILE_OFFLINE,
      }
    )
  );
}

/**
 * Cursor-paginated invoices for an organization. Mirrors the legacy
 * `useOrgInvoices` surface (flat `entries`) but pages through
 * `organizations.invoicesPage` with `useInfiniteQuery` so the screen can offer
 * \"Load more\" instead of loading every invoice at once.
 */
export function useOrgInvoicesPage(organizationId: string | null) {
  const trpc = useTRPC();
  const query = useInfiniteQuery(buildOrgInvoicesPageQueryOptions(trpc, organizationId));

  const pages = query.data?.pages;
  const entries = useMemo(() => (pages ?? []).flatMap(page => page.entries), [pages]);
  // `hasNextPage` folds the builder's refusal bound into the server's last-page
  // `hasMore`, so the "Load more" control hides at the retention bound.
  const hasMore = query.hasNextPage;
  // The hidden "Load more" alone cannot say whether the list ended or was cut
  // by the bound; the last page's own `hasMore` answers it.
  const isRetentionLimited = stoppedAtRetentionBound(
    pages?.length ?? 0,
    pages?.at(-1)?.hasMore === true
  );

  return { query, entries, hasMore, isRetentionLimited };
}
