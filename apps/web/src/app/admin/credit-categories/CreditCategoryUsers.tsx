'use client';

import { adminFetch } from '@/lib/admin/admin-fetch';

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ArrowUpDown, ArrowUp, ArrowDown } from 'lucide-react';
import { AdminTablePagination } from '../components/AdminTablePagination';
import { UserSearchInput } from '../components/UserSearchInput';
import { UserAvatarLink } from '../components/UserAvatarLink';
import { sortableFields, type SortConfig, type SortableField } from '@/types/admin';
import {
  parsePageNumber,
  parsePageSize,
  type PageSize,
} from '@kilocode/web-shared/types/pagination';
import { formatMicrodollars } from '@/lib/admin-utils';
import { formatIsoDateTime_IsoOrderNoSeconds } from '@/lib/utils';
import type { CreditCategoryUsersApiResponse } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';

interface CreditCategoryUsersProps {
  creditCategoryKey: string;
}

type CreditCategoryUsersSortOrder = 'asc' | 'desc';

interface CreditCategoryUsersTableState {
  page: number;
  pageSize: PageSize;
  search: string;
  sortBy: SortableField;
  sortOrder: CreditCategoryUsersSortOrder;
}

const DEFAULT_SORT_BY: SortableField = 'created_at';
const DEFAULT_SORT_ORDER: CreditCategoryUsersSortOrder = 'desc';

function isSortableField(value: string): value is SortableField {
  return (sortableFields as readonly string[]).includes(value);
}

function parseTableState(searchParams: {
  get(name: string): string | null;
}): CreditCategoryUsersTableState {
  const rawSortBy = searchParams.get('sortBy');
  const rawSortOrder = searchParams.get('sortOrder');

  return {
    page: parsePageNumber(searchParams.get('page')),
    pageSize: parsePageSize(searchParams.get('limit')),
    search: searchParams.get('search') || '',
    sortBy: rawSortBy && isSortableField(rawSortBy) ? rawSortBy : DEFAULT_SORT_BY,
    sortOrder:
      rawSortOrder === 'asc' || rawSortOrder === 'desc' ? rawSortOrder : DEFAULT_SORT_ORDER,
  };
}

function toQueryParams(state: CreditCategoryUsersTableState): Record<string, string> {
  return {
    search: state.search,
    page: state.page.toString(),
    limit: state.pageSize.toString(),
    sortBy: state.sortBy,
    sortOrder: state.sortOrder,
  };
}

function SortableButton({
  field,
  children,
  sortConfig,
  onSort,
}: {
  field: SortableField;
  children: React.ReactNode;
  sortConfig: SortConfig;
  onSort: (field: SortableField) => void;
}) {
  const getSortIcon = (field: SortableField) => {
    if (!sortConfig || sortConfig.field !== field) {
      return <ArrowUpDown className="ml-2 h-4 w-4" />;
    }
    return sortConfig.direction === 'asc' ? (
      <ArrowUp className="ml-2 h-4 w-4" />
    ) : (
      <ArrowDown className="ml-2 h-4 w-4" />
    );
  };

  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => onSort(field)}
      className={`h-8 pr-2 pl-0 lg:pr-3 ${sortConfig?.field === field ? 'text-primary font-bold' : ''}`}
    >
      {children}
      {getSortIcon(field)}
    </Button>
  );
}

export function CreditCategoryUsersTable({ creditCategoryKey }: CreditCategoryUsersProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const searchParamsString = searchParams.toString();

  const [data, setData] = useState<CreditCategoryUsersApiResponse>();
  const [isLoading, setIsLoading] = useState(true);
  const [isSearching, setIsSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tableStateOverride, setTableStateOverride] = useState<{
    searchParamsString: string;
    creditCategoryKey: string;
    state: CreditCategoryUsersTableState;
  } | null>(null);

  const parsedTableState = parseTableState(searchParams);
  let activeTableStateOverride = tableStateOverride;
  if (
    tableStateOverride &&
    (tableStateOverride.searchParamsString !== searchParamsString ||
      tableStateOverride.creditCategoryKey !== creditCategoryKey)
  ) {
    // URL-driven navigation or a category change supersedes local interaction state.
    activeTableStateOverride = null;
    setTableStateOverride(null);
  }

  const tableState = activeTableStateOverride?.state ?? parsedTableState;
  const tableStateRef = useRef(tableState);
  tableStateRef.current = tableState;

  const {
    pageSize: currentPageSize,
    search: currentSearch,
    sortBy: currentSortBy,
    sortOrder: currentSortOrder,
  } = tableState;

  const sortConfig: SortConfig = useMemo(
    () => ({
      field: currentSortBy,
      direction: currentSortOrder,
    }),
    [currentSortBy, currentSortOrder]
  );

  const updateUrl = useCallback(
    (params: Record<string, string>) => {
      const newSearchParams = new URLSearchParams(window.location.search);

      Object.entries(params).forEach(([key, value]) => {
        if (value) {
          newSearchParams.set(key, value);
        } else {
          newSearchParams.delete(key);
        }
      });

      const queryString = newSearchParams.toString();
      const nextUrl = `/admin/credit-categories/${encodeURIComponent(creditCategoryKey)}${queryString ? `?${queryString}` : ''}${window.location.hash}`;

      try {
        window.history.replaceState(window.history.state, '', nextUrl);
      } catch {
        // Restricted environments can reject history updates; table state still updates.
      }
    },
    [creditCategoryKey]
  );

  const applyTableState = useCallback(
    (update: (state: CreditCategoryUsersTableState) => CreditCategoryUsersTableState) => {
      const nextState = update(tableStateRef.current);
      tableStateRef.current = nextState;
      updateUrl(toQueryParams(nextState));
      setTableStateOverride({
        searchParamsString,
        creditCategoryKey,
        state: nextState,
      });
    },
    [updateUrl, searchParamsString, creditCategoryKey]
  );

  const handleSearchChange = useCallback(
    (searchTerm: string) => {
      applyTableState(prev => ({
        ...prev,
        search: searchTerm,
        page: 1, // Reset to first page when searching
      }));
    },
    [applyTableState]
  );

  const handleSort = useCallback(
    (field: SortableField) => {
      applyTableState(prev => ({
        ...prev,
        page: 1, // Reset to first page when sorting
        sortBy: field,
        sortOrder: prev.sortBy === field && prev.sortOrder === 'asc' ? 'desc' : 'asc',
      }));
    },
    [applyTableState]
  );

  const handleRowClick = useCallback(
    (userId: string) => {
      router.push(`/admin/users/${encodeURIComponent(userId)}`);
    },
    [router]
  );

  const handlePageChange = useCallback(
    (page: number) => {
      applyTableState(prev => ({
        ...prev,
        page,
      }));
    },
    [applyTableState]
  );

  const handlePageSizeChange = useCallback(
    (pageSize: PageSize) => {
      applyTableState(prev => ({
        ...prev,
        page: 1,
        pageSize,
      }));
    },
    [applyTableState]
  );

  const requestKey = new URLSearchParams(toQueryParams(tableState)).toString();

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      const isInitialLoad = data === undefined;
      if (isInitialLoad) {
        setIsLoading(true);
        setIsSearching(false);
      } else {
        setIsSearching(true);
      }
      setError(null);

      try {
        const response = await adminFetch(
          `/admin/api/credit-categories/${encodeURIComponent(creditCategoryKey)}?${requestKey}`
        );

        if (!response.ok) {
          if (response.status === 404) {
            throw new Error('Credit category not found: ' + creditCategoryKey);
          }
          throw new Error('Failed to fetch credit category details: ' + creditCategoryKey);
        }

        const newData: CreditCategoryUsersApiResponse = await response.json();
        if (cancelled) return;
        setData(newData);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'An error occurred');
        console.error('Error fetching credit category details:', err);
      } finally {
        if (!cancelled) {
          if (isInitialLoad) {
            setIsLoading(false);
          } else {
            setIsSearching(false);
          }
        }
      }
    };

    void load();

    return () => {
      cancelled = true;
    };
  }, [creditCategoryKey, requestKey]);

  if (error) {
    return (
      <div className="py-8 text-center">
        <p className="text-muted-foreground text-sm">
          Failed to load credit category details: {error}
        </p>
      </div>
    );
  }

  if (isLoading || !data) {
    return (
      <div className="space-y-4">
        <div className="bg-muted h-8 w-1/3 animate-pulse rounded" />
        <div className="bg-muted h-4 w-1/2 animate-pulse rounded" />
        <div className="bg-muted h-32 animate-pulse rounded" />
      </div>
    );
  }

  const { users } = data;

  return (
    <div className="space-y-4">
      {/* Search Section */}
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-semibold">Participating Users</h2>
        <div className="w-80">
          <UserSearchInput
            value={currentSearch}
            onChange={handleSearchChange}
            isLoading={isSearching}
            placeholder="Search by email..."
          />
        </div>
      </div>

      <div className="overflow-hidden rounded-lg border">
        <Table>
          <TableHeader className="bg-muted">
            <TableRow>
              <TableHead className="w-[300px]">
                <SortableButton
                  field="google_user_email"
                  sortConfig={sortConfig}
                  onSort={handleSort}
                >
                  User
                </SortableButton>
              </TableHead>
              <TableHead className="w-[120px]">Credit Amount</TableHead>
              <TableHead className="w-[150px]">Credit Date (UTC)</TableHead>
              <TableHead className="w-[150px]">
                <SortableButton field="created_at" sortConfig={sortConfig} onSort={handleSort}>
                  User Joined At (UTC)
                </SortableButton>
              </TableHead>
              <TableHead className="w-[120px]">
                <SortableButton
                  field="microdollars_used"
                  sortConfig={sortConfig}
                  onSort={handleSort}
                >
                  User&apos;s Usage
                </SortableButton>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              Array.from({ length: 10 }).map((_, index) => (
                <TableRow key={index}>
                  <TableCell>
                    <div className="flex items-center space-x-3">
                      <div className="bg-muted h-8 w-8 animate-pulse rounded-full" />
                      <div className="bg-muted h-4 w-[200px] animate-pulse rounded" />
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="bg-muted h-4 w-[100px] animate-pulse rounded" />
                  </TableCell>
                  <TableCell>
                    <div className="bg-muted h-4 w-[80px] animate-pulse rounded" />
                  </TableCell>
                  <TableCell>
                    <div className="bg-muted h-4 w-[80px] animate-pulse rounded" />
                  </TableCell>
                  <TableCell>
                    <div className="bg-muted h-4 w-[100px] animate-pulse rounded" />
                  </TableCell>
                </TableRow>
              ))
            ) : users.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="py-8 text-center">
                  <div className="flex flex-col items-center gap-2">
                    <p className="text-muted-foreground">
                      {currentSearch
                        ? `No users found matching "${currentSearch}".`
                        : 'No users found for this credit category.'}
                    </p>
                    {currentSearch && (
                      <p className="text-muted-foreground text-sm">
                        Try adjusting your search terms or clear the search to see all users.
                      </p>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              users.map(row => (
                <TableRow
                  key={row.credit_transaction_id}
                  className="hover:bg-muted/50 cursor-pointer transition-colors"
                  onClick={() => handleRowClick(row.kilo_user_id)}
                >
                  <TableCell className="p-0 font-medium">
                    <div className="flex items-center px-4 py-1">
                      <UserAvatarLink
                        user={{
                          id: row.kilo_user_id,
                          google_user_name: row.google_user_name,
                          google_user_image_url: row.google_user_image_url,
                          google_user_email: row.google_user_email,
                        }}
                        className="flex items-center space-x-3"
                        avatarClassName="h-6 w-6 rounded-full"
                        nameClassName="hidden"
                      />
                      <span className="ml-3">{row.google_user_email}</span>
                      {row.is_admin && (
                        <Badge variant="secondary" className="ml-3 text-xs">
                          Admin
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>{formatMicrodollars(row.transaction_amount)}</TableCell>
                  <TableCell>{formatIsoDateTime_IsoOrderNoSeconds(row.transaction_date)}</TableCell>
                  <TableCell>{formatIsoDateTime_IsoOrderNoSeconds(row.created_at)}</TableCell>
                  <TableCell>{formatMicrodollars(row.microdollars_used)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <AdminTablePagination
        pagination={data.pagination}
        pageSize={currentPageSize}
        onPageChange={handlePageChange}
        onPageSizeChange={handlePageSizeChange}
        isLoading={isLoading}
      />
    </div>
  );
}
