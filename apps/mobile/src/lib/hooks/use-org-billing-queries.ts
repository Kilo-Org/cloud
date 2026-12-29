import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import {
  type OrgAuditLogFilters,
  toAuditLogListFilterInput,
} from '@/components/organization/audit-log-filters';
import { hasRetentionBudget, withInfiniteRetention } from '@/lib/query/infinite-retention';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { trpcClient, useTRPC } from '@/lib/trpc';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/**
 * The organization's seat subscription. `enabled` must be the billing role's
 * own answer: the procedure is `organizationBillingProcedure`, so a member's
 * request would be refused rather than answered emptily.
 */
export function useOrgSeatSubscription(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.subscription.get.queryOptions(
      { organizationId: organizationId ?? '' },
      { enabled: enabled && organizationId != null }
    )
  );
}

/**
 * Seats used against seats purchased. `organizationMemberProcedure`, so every
 * member may read it — and it answers without a Stripe round trip, which is why
 * the seats row does not wait on the subscription read.
 */
export function useOrgSeats(organizationId: string | null) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.seats.queryOptions(
      { organizationId: organizationId ?? '' },
      { enabled: organizationId != null }
    )
  );
}

/** Auto top-up status and the two amounts it uses. Billing role only. */
export function useOrgAutoTopUpConfig(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.autoTopUp.getConfig.queryOptions(
      { organizationId: organizationId ?? '' },
      { enabled: enabled && organizationId != null }
    )
  );
}

export type OrgAuditLogEntry = RouterOutputs['organizations']['auditLogs']['list']['logs'][number];
type OrgAuditLogPage = RouterOutputs['organizations']['auditLogs']['list'];

/**
 * The one key of the organization's audit log, so the mutations that add a row
 * refresh the entry this screen pages.
 */
export function orgAuditLogQueryKey(organizationId: string | null) {
  return ['organizations.auditLogs.list', organizationId] as const;
}

/**
 * The filtered view keeps the unfiltered key's two-element prefix, so the
 * mutation reconciles that invalidate `orgAuditLogQueryKey` clear both the
 * unfiltered and every filtered cache through TanStack Query's prefix match.
 * With no active filters it is exactly the unfiltered key.
 */
export function orgAuditLogFilteredQueryKey(
  organizationId: string | null,
  filters: OrgAuditLogFilters
) {
  const filterInput = toAuditLogListFilterInput(filters);
  if (Object.keys(filterInput).length === 0) {
    return orgAuditLogQueryKey(organizationId);
  }
  return [...orgAuditLogQueryKey(organizationId), filterInput] as const;
}

/**
 * The audit log's cursor is `before` — a timestamp — and tRPC's
 * `infiniteQueryOptions` folds the page param into `cursor`, so this query
 * calls the procedure itself with its own key.
 *
 * The entry originates on the server: it is written by the procedure the app
 * calls, never by the app itself. The organization mutation hooks reconcile
 * this key after every write that can add a row — organization update and
 * rename, member invite, role, limit and removal, invite revocation, the
 * minimum-balance alert, groups, custom modes, the code reviewer, model access
 * and gateway settings, guardrails, and Bitbucket connect, token rotation and
 * disconnect — so a reader who just made one of those changes sees it on the
 * next open instead of the rows cached before it.
 */
export function useOrgAuditLogPage(
  organizationId: string | null,
  enabled: boolean,
  filters: OrgAuditLogFilters = {}
) {
  // Declared rather than cast: the first page carries no `before`, and the
  // generic must still admit a timestamp for every page after it.
  const initialPageParam: string | undefined = undefined;
  const filterInput = toAuditLogListFilterInput(filters);
  const query = useInfiniteQuery(
    withInfiniteRetention({
      // A filter change moves to its own key, so pagination starts at page one
      // with `pageParam` undefined instead of reusing another filter's `before`.
      queryKey: orgAuditLogFilteredQueryKey(organizationId, filters),
      enabled: enabled && organizationId != null,
      initialPageParam,
      queryFn: ({ pageParam }: { pageParam: string | undefined }) =>
        trpcClient.organizations.auditLogs.list.query({
          organizationId: organizationId ?? '',
          ...filterInput,
          ...(pageParam === undefined ? {} : { before: pageParam }),
        }),
      getNextPageParam: (lastPage: OrgAuditLogPage, pages: OrgAuditLogPage[]) =>
        lastPage.hasNext && hasRetentionBudget(pages.length)
          ? (lastPage.oldestTimestamp ?? undefined)
          : undefined,
      ...SETTLE_WHILE_OFFLINE,
    })
  );

  const pages = query.data?.pages;
  const entries = useMemo(() => (pages ?? []).flatMap(page => page.logs), [pages]);
  return { query, entries, hasMore: query.hasNextPage };
}

export type OrgRequestLogEntry = RouterOutputs['organizations']['requestLogs']['list'][number];

/**
 * One hour of the organization's gateway requests, newest first.
 *
 * The procedure answers at most 100 rows from the hour before `startTime`
 * (`REQUEST_LOGS_LIMIT` and `REQUEST_LOGS_WINDOW_HOURS` in apps/web), so the
 * window end is this screen's paging control: every end time is its own query
 * key, and stepping to another hour asks the server instead of filtering a page
 * the app already holds. `enabled` must be the billing role's own verdict,
 * because the procedure refuses every other role rather than answering emptily.
 */
export function useOrgRequestLogs(
  organizationId: string | null,
  startTime: string,
  enabled: boolean
) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.requestLogs.list.queryOptions(
      { organizationId: organizationId ?? '', startTime },
      // A paused first read leaves the window skeleton with no retry: the read
      // neither answers nor fails while the online manager holds the device
      // offline. It settles instead, and the reconnect refetch comes with it.
      { enabled: enabled && organizationId != null, ...SETTLE_WHILE_OFFLINE }
    )
  );
}
