'use client';

import { adminFetch } from '@/lib/admin/admin-fetch';

import { useCallback, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { Table } from '@/components/ui/table';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { UserTableHeader } from './UserTableHeader';
import { UserTableBody } from './UserTableBody';
import { AdminTablePagination } from './AdminTablePagination';
import { UserFilters } from './UserFilters';
import type {
  UsersApiResponse,
  SortConfig,
  SortableField,
  HasValidationFilter,
  BlockedStatusFilter,
  OrgMembershipFilter,
  PaymentStatusFilter,
  AutoTopUpFilter,
} from '@/types/admin';
import {
  ascendingFirstFields,
  parseAutoTopUpFilter,
  parseBlockedStatusFilter,
  parseHasValidationFilter,
  parseOrgMembershipFilter,
  parsePaymentStatusFilter,
  sortableFields,
} from '@/types/admin';
import {
  parsePageNumber,
  parsePageSize,
  type PageSize,
} from '@kilocode/web-shared/types/pagination';

function toSortedSearchParams(obj: Record<string, unknown>): URLSearchParams {
  const params = new URLSearchParams();
  const keys = Object.keys(obj).sort();
  for (const key of keys) {
    const value = obj[key];
    if (value) params.set(key, String(value));
  }
  return params;
}

type UsersTableState = {
  page: string;
  limit: PageSize;
  sortBy: SortableField;
  sortOrder: 'asc' | 'desc';
  search: string;
  notesSearch: string;
  hasValidationStytch: HasValidationFilter;
  hasValidationNovelCard: HasValidationFilter;
  blockedStatus: BlockedStatusFilter;
  orgMembership: OrgMembershipFilter;
  paymentStatus: PaymentStatusFilter;
  autoTopUp: AutoTopUpFilter;
};

const USER_TABLE_PARAM_KEYS = [
  'page',
  'limit',
  'sortBy',
  'sortOrder',
  'search',
  'notesSearch',
  'hasValidationStytch',
  'hasValidationNovelCard',
  'blockedStatus',
  'orgMembership',
  'paymentStatus',
  'autoTopUp',
] as const;

const sortOrders = ['asc', 'desc'] as const;

function parseSortableField(value: string | null): SortableField {
  return sortableFields.find(field => field === value) ?? 'created_at';
}

function parseSortOrder(value: string | null): 'asc' | 'desc' {
  return sortOrders.find(order => order === value) ?? 'desc';
}

function parseTableState(searchParams: { get(name: string): string | null }): UsersTableState {
  return {
    page: parsePageNumber(searchParams.get('page')).toString(),
    limit: parsePageSize(searchParams.get('limit')),
    sortBy: parseSortableField(searchParams.get('sortBy')),
    sortOrder: parseSortOrder(searchParams.get('sortOrder')),
    search: searchParams.get('search') || '',
    notesSearch: searchParams.get('notesSearch') || '',
    hasValidationStytch: parseHasValidationFilter(searchParams.get('hasValidationStytch')),
    hasValidationNovelCard: parseHasValidationFilter(searchParams.get('hasValidationNovelCard')),
    blockedStatus: parseBlockedStatusFilter(searchParams.get('blockedStatus')),
    orgMembership: parseOrgMembershipFilter(searchParams.get('orgMembership')),
    paymentStatus: parsePaymentStatusFilter(searchParams.get('paymentStatus')),
    autoTopUp: parseAutoTopUpFilter(searchParams.get('autoTopUp')),
  };
}

export function UsersTable() {
  const searchParams = useSearchParams();
  const searchParamsString = searchParams.toString();
  const [tableStateOverride, setTableStateOverride] = useState<{
    searchParamsString: string;
    state: UsersTableState;
  } | null>(null);

  const parsedTableState = useMemo(() => parseTableState(searchParams), [searchParams]);

  let activeTableStateOverride = tableStateOverride;
  if (tableStateOverride && tableStateOverride.searchParamsString !== searchParamsString) {
    // External URL navigation supersedes local interaction state.
    activeTableStateOverride = null;
    setTableStateOverride(null);
  }

  const queryStringState = activeTableStateOverride?.state ?? parsedTableState;
  const tableStateRef = useRef(queryStringState);
  tableStateRef.current = queryStringState;

  const sortConfig: SortConfig = useMemo(
    () => ({
      field: queryStringState.sortBy,
      direction: queryStringState.sortOrder,
    }),
    [queryStringState.sortBy, queryStringState.sortOrder]
  );

  const { data, isLoading, error, isFetching } = useQuery({
    queryKey: ['admin-users', queryStringState] as const,
    queryFn: async ({ queryKey: [, params], signal }) => {
      const response = await adminFetch(
        `/admin/api/users?${toSortedSearchParams(params).toString()}`,
        {
          signal,
        }
      );

      if (!response.ok) {
        throw new Error('Failed to fetch users');
      }

      return (await response.json()) as UsersApiResponse;
    },
  });

  const updateUrl = useCallback((state: UsersTableState, omitPage: boolean) => {
    const params = new URLSearchParams(window.location.search);
    for (const key of USER_TABLE_PARAM_KEYS) {
      params.delete(key);
    }

    const stateParams = toSortedSearchParams({
      ...state,
      page: omitPage ? '' : state.page,
    });
    for (const [key, value] of stateParams) {
      params.set(key, value);
    }

    const sortedParams = new URLSearchParams();
    for (const [key, value] of Array.from(params.entries()).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )) {
      sortedParams.append(key, value);
    }

    const queryString = sortedParams.toString();
    const pathAndQuery = `${window.location.pathname}${queryString ? `?${queryString}` : ''}`;
    const nextUrl = `${pathAndQuery}${window.location.hash}`;

    try {
      window.history.replaceState(window.history.state, '', nextUrl);
    } catch {
      // Restricted environments can reject history updates; table state still updates.
    }
  }, []);

  const pushWith = useCallback(
    (overrides: Partial<UsersTableState>) => {
      const previous = tableStateRef.current;
      const merged = { ...previous, ...overrides };
      const nextState: UsersTableState = {
        ...merged,
        page: parsePageNumber(merged.page).toString(),
      };
      tableStateRef.current = nextState;
      updateUrl(nextState, overrides.page === '');
      setTableStateOverride({
        searchParamsString,
        state: nextState,
      });
    },
    [searchParamsString, updateUrl]
  );

  const handleSearchChange = useCallback(
    (search: string) => pushWith({ search: search, page: '' }),
    [pushWith]
  );

  const handleNotesSearchChange = useCallback(
    (notesSearch: string) => pushWith({ notesSearch: notesSearch, page: '' }),
    [pushWith]
  );

  const handleHasValidationStytchChange = useCallback(
    (hasValidationStytch: HasValidationFilter) =>
      pushWith({ hasValidationStytch: hasValidationStytch, page: '' }),
    [pushWith]
  );

  const handleHasValidationNovelCardChange = useCallback(
    (hasValidationNovelCard: HasValidationFilter) =>
      pushWith({ hasValidationNovelCard: hasValidationNovelCard, page: '' }),
    [pushWith]
  );

  const handleBlockedStatusChange = useCallback(
    (blockedStatus: BlockedStatusFilter) => pushWith({ blockedStatus: blockedStatus, page: '' }),
    [pushWith]
  );

  const handleOrgMembershipChange = useCallback(
    (orgMembership: OrgMembershipFilter) => pushWith({ orgMembership: orgMembership, page: '' }),
    [pushWith]
  );

  const handlePaymentStatusChange = useCallback(
    (paymentStatus: PaymentStatusFilter) => pushWith({ paymentStatus: paymentStatus, page: '' }),
    [pushWith]
  );

  const handleAutoTopUpChange = useCallback(
    (autoTopUp: AutoTopUpFilter) => pushWith({ autoTopUp: autoTopUp, page: '' }),
    [pushWith]
  );

  const handleSort = useCallback(
    (field: SortableField) => {
      const currentState = tableStateRef.current;
      const isAscFirst = ascendingFirstFields.includes(field);
      const defaultDirection = isAscFirst ? 'asc' : 'desc';
      const alternateDirection = isAscFirst ? 'desc' : 'asc';

      const newDirection =
        currentState.sortBy === field && currentState.sortOrder === defaultDirection
          ? alternateDirection
          : defaultDirection;

      pushWith({ sortBy: field, sortOrder: newDirection, page: '' });
    },
    [pushWith]
  );

  const handlePageChange = useCallback(
    (page: number) => pushWith({ page: page.toString() }),
    [pushWith]
  );

  const handlePageSizeChange = useCallback(
    (pageSize: PageSize) => pushWith({ limit: pageSize, page: '' }),
    [pushWith]
  );

  if (error) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Error</CardTitle>
          <CardDescription>Failed to load users</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground text-sm">
            {error instanceof Error ? error.message : 'An error occurred'}
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <div
      className="inline-grid auto-rows-min gap-y-4"
      style={{ gridTemplateColumns: 'min-content' }}
    >
      <UserFilters
        search={queryStringState.search}
        onSearchChange={handleSearchChange}
        hasValidationStytch={queryStringState.hasValidationStytch}
        hasValidationNovelCard={queryStringState.hasValidationNovelCard}
        onHasValidationStytchChange={handleHasValidationStytchChange}
        onHasValidationNovelCardChange={handleHasValidationNovelCardChange}
        blockedStatus={queryStringState.blockedStatus}
        onBlockedStatusChange={handleBlockedStatusChange}
        orgMembership={queryStringState.orgMembership}
        onOrgMembershipChange={handleOrgMembershipChange}
        paymentStatus={queryStringState.paymentStatus}
        onPaymentStatusChange={handlePaymentStatusChange}
        autoTopUp={queryStringState.autoTopUp}
        onAutoTopUpChange={handleAutoTopUpChange}
        notesSearch={queryStringState.notesSearch}
        onNotesSearchChange={handleNotesSearchChange}
        isLoading={isFetching}
      />

      <div className="rounded-lg border">
        <Table>
          <UserTableHeader sortConfig={sortConfig} onSort={handleSort} />
          <UserTableBody
            users={data?.users || []}
            isLoading={isLoading}
            searchTerm={queryStringState.search}
          />
        </Table>
      </div>

      <AdminTablePagination
        pagination={
          data?.pagination || {
            page: 1,
            total: 0,
            totalPages: 1,
            limit: queryStringState.limit,
          }
        }
        onPageChange={handlePageChange}
        onPageSizeChange={handlePageSizeChange}
        isLoading={isLoading}
      />
    </div>
  );
}
