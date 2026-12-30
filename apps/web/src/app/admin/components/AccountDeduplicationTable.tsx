'use client';

import { adminFetch } from '@/lib/admin/admin-fetch';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams, usePathname } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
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
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { formatRelativeTime, formatMicrodollars } from '@/lib/admin-utils';
import { CopyTextButton } from '@/components/admin/CopyEmailButton';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import type { AccountDeduplicationResponse } from '../api/account-deduplication/route';
import { parsePageNumber } from '@kilocode/web-shared/types/pagination';
import {
  ACCOUNT_DEDUPLICATION_DEFAULT_LIMIT,
  ACCOUNT_DEDUPLICATION_MIN_ACCOUNTS,
} from '@/lib/admin/account-deduplication-query';

const MIN_ACCOUNTS_DEBOUNCE_MS = 300;

interface AccountDeduplicationTableState {
  page: number;
  minAccounts: number;
  hideAllBlocked: boolean;
}

function parseMinAccounts(value: string | null | undefined): number {
  return Math.max(
    ACCOUNT_DEDUPLICATION_MIN_ACCOUNTS,
    parseInt(value ?? String(ACCOUNT_DEDUPLICATION_MIN_ACCOUNTS), 10) ||
      ACCOUNT_DEDUPLICATION_MIN_ACCOUNTS
  );
}

function parseTableState(searchParams: {
  get(name: string): string | null;
}): AccountDeduplicationTableState {
  return {
    page: parsePageNumber(searchParams.get('page')),
    minAccounts: parseMinAccounts(searchParams.get('minAccounts')),
    hideAllBlocked: searchParams.get('hideAllBlocked') === 'true',
  };
}

function applyTableStateUpdates(
  state: AccountDeduplicationTableState,
  updates: Record<string, string>
): AccountDeduplicationTableState {
  const next = { ...state };
  if (updates.page !== undefined) {
    next.page = parsePageNumber(updates.page);
  }
  if (updates.minAccounts !== undefined) {
    next.minAccounts = parseMinAccounts(updates.minAccounts);
  }
  if (updates.hideAllBlocked !== undefined) {
    next.hideAllBlocked = updates.hideAllBlocked === 'true';
  }
  return next;
}

export function AccountDeduplicationTable() {
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const searchParamsString = searchParams.toString();

  const [tableStateOverride, setTableStateOverride] = useState<{
    searchParamsString: string;
    state: AccountDeduplicationTableState;
  } | null>(null);

  const parsedTableState = parseTableState(searchParams);
  let activeTableStateOverride = tableStateOverride;
  if (tableStateOverride && tableStateOverride.searchParamsString !== searchParamsString) {
    // URL-driven navigation (e.g. back/forward) supersedes local filter state.
    activeTableStateOverride = null;
    setTableStateOverride(null);
  }

  const tableState = activeTableStateOverride?.state ?? parsedTableState;
  const tableStateRef = useRef(tableState);
  tableStateRef.current = tableState;

  const { page, minAccounts, hideAllBlocked } = tableState;

  const updateParams = useCallback(
    (updates: Record<string, string>) => {
      const nextState = applyTableStateUpdates(tableStateRef.current, updates);
      tableStateRef.current = nextState;

      const params = new URLSearchParams(window.location.search);
      for (const [key, value] of Object.entries(updates)) {
        params.set(key, value);
      }
      const queryString = params.toString();
      const nextUrl = `${pathname}${queryString ? `?${queryString}` : ''}${window.location.hash}`;

      try {
        window.history.replaceState(window.history.state, '', nextUrl);
      } catch {
        // Restricted environments can reject history updates; table state still updates.
      }

      setTableStateOverride({ searchParamsString, state: nextState });
    },
    [pathname, searchParamsString]
  );

  const [minAccountsInput, setMinAccountsInput] = useState(() => String(minAccounts));
  const minAccountsInputRef = useRef(minAccountsInput);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const minAccountsRef = useRef(minAccounts);
  const updateParamsRef = useRef(updateParams);
  minAccountsRef.current = minAccounts;
  updateParamsRef.current = updateParams;

  const clearDebounceTimer = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    // Sync external URL changes (e.g. back/forward navigation) unless a newer
    // edit is still waiting to be committed.
    if (debounceTimerRef.current !== null) return;
    const next = String(minAccounts);
    minAccountsInputRef.current = next;
    setMinAccountsInput(next);
  }, [minAccounts]);

  useEffect(() => clearDebounceTimer, [clearDebounceTimer]);

  const { data, isLoading, isError } = useQuery<AccountDeduplicationResponse>({
    queryKey: ['account-deduplication', page, minAccounts, hideAllBlocked],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({
        page: String(page),
        limit: String(ACCOUNT_DEDUPLICATION_DEFAULT_LIMIT),
        minAccounts: String(minAccounts),
        hideAllBlocked: String(hideAllBlocked),
      });
      const res = await adminFetch(`/admin/api/account-deduplication?${params}`, { signal });
      if (!res.ok) {
        throw new Error(`Failed to load duplicate accounts (${res.status})`);
      }
      return res.json() as Promise<AccountDeduplicationResponse>;
    },
  });

  const pagination = data?.pagination;
  const groups = data?.groups ?? [];
  const hasNext = pagination ? page < pagination.totalPages : false;
  const hasPrev = page > 1;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-muted-foreground text-sm">
          Users sharing the same normalized email address. Each group may indicate duplicate
          accounts.
        </p>
        {pagination && (
          <Badge variant="secondary">
            {pagination.total.toLocaleString()} duplicate group{pagination.total !== 1 ? 's' : ''}
          </Badge>
        )}
      </div>

      <div className="flex items-end gap-4">
        <div className="space-y-1">
          <Label htmlFor="min-accounts">Min. accounts per email</Label>
          <Input
            id="min-accounts"
            type="number"
            min={ACCOUNT_DEDUPLICATION_MIN_ACCOUNTS}
            value={minAccountsInput}
            onChange={e => {
              const raw = e.target.value;
              minAccountsInputRef.current = raw;
              setMinAccountsInput(raw);
              clearDebounceTimer();
              const parsed = parseInt(raw, 10);
              if (!Number.isInteger(parsed) || parsed < ACCOUNT_DEDUPLICATION_MIN_ACCOUNTS) return;
              debounceTimerRef.current = setTimeout(() => {
                debounceTimerRef.current = null;
                if (parsed === minAccountsRef.current) return;
                updateParamsRef.current({ minAccounts: String(parsed), page: '1' });
              }, MIN_ACCOUNTS_DEBOUNCE_MS);
            }}
            onBlur={() => {
              const parsed = parseInt(minAccountsInputRef.current, 10);
              if (Number.isInteger(parsed) && parsed >= ACCOUNT_DEDUPLICATION_MIN_ACCOUNTS) return;
              clearDebounceTimer();
              const restored = String(minAccountsRef.current);
              minAccountsInputRef.current = restored;
              setMinAccountsInput(restored);
            }}
            className="w-28"
          />
        </div>
        <div className="flex items-center gap-2 pb-1">
          <Checkbox
            id="hide-all-blocked"
            checked={hideAllBlocked}
            onCheckedChange={checked => {
              updateParams({ hideAllBlocked: String(checked), page: '1' });
            }}
          />
          <Label htmlFor="hide-all-blocked" className="cursor-pointer text-sm font-normal">
            Hide fully blocked groups
          </Label>
        </div>
      </div>

      <div className="rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Normalized Email</TableHead>
              <TableHead>User</TableHead>
              <TableHead>Email</TableHead>
              <TableHead>Created</TableHead>
              <TableHead>Acquired</TableHead>
              <TableHead>Used</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              Array.from({ length: 6 }).map((_, i) => (
                <TableRow key={i}>
                  {Array.from({ length: 7 }).map((_, j) => (
                    <TableCell key={j}>
                      <Skeleton className="h-4 w-24" />
                    </TableCell>
                  ))}
                </TableRow>
              ))
            ) : isError ? (
              <TableRow>
                <TableCell colSpan={7} className="h-24 text-center">
                  <p className="text-destructive">Could not load duplicate accounts.</p>
                </TableCell>
              </TableRow>
            ) : groups.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="h-24 text-center">
                  <p className="text-muted-foreground">No duplicate accounts found.</p>
                </TableCell>
              </TableRow>
            ) : (
              groups.map(group => (
                <DuplicateGroupRows
                  key={group.normalized_email}
                  normalizedEmail={group.normalized_email}
                  accountCount={group.account_count}
                  users={group.users}
                />
              ))
            )}
          </TableBody>
        </Table>
      </div>

      {pagination && pagination.totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-muted-foreground text-sm">
            Page {pagination.page} of {pagination.totalPages}
          </p>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={!hasPrev}
              onClick={() => updateParams({ page: String(page - 1) })}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!hasNext}
              onClick={() => updateParams({ page: String(page + 1) })}
            >
              Next
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function DuplicateGroupRows({
  normalizedEmail,
  accountCount,
  users,
}: {
  normalizedEmail: string;
  accountCount: number;
  users: AccountDeduplicationResponse['groups'][number]['users'];
}) {
  const isPartial = users.length < accountCount;
  return (
    <>
      {users.map((user, i) => (
        <TableRow
          key={user.id}
          className={`${isBlockedAccount(user) ? 'bg-red-950/30' : ''} ${i === users.length - 1 ? 'border-b-2 border-b-border' : ''}`}
        >
          {i === 0 ? (
            <TableCell rowSpan={users.length} className="align-top font-mono text-xs">
              <div className="flex flex-col gap-1">
                <span>{normalizedEmail}</span>
                <div className="flex items-center gap-1">
                  <Badge variant="secondary">
                    {isPartial ? `${users.length} of ${accountCount}` : accountCount}
                  </Badge>
                  <CopyTextButton
                    text={users.map(u => u.google_user_email).join('\n')}
                    description={
                      isPartial
                        ? `Copy the ${users.length} listed email addresses; ${accountCount - users.length} more accounts in this group are not listed`
                        : undefined
                    }
                    showText
                  />
                </div>
              </div>
            </TableCell>
          ) : null}
          <TableCell>
            <div className="flex items-center gap-2">
              <img
                src={user.google_user_image_url}
                alt=""
                className="h-6 w-6 rounded-full"
                onError={e => {
                  (e.target as HTMLImageElement).src = '/default-avatar.svg';
                }}
              />
              <a
                href={`/admin/users/${encodeURIComponent(user.id)}`}
                className="text-sm font-medium hover:underline"
              >
                {user.google_user_name}
              </a>
            </div>
          </TableCell>
          <TableCell>
            <a
              href={`/admin/users/${encodeURIComponent(user.id)}`}
              className="text-sm hover:underline"
            >
              {user.google_user_email}
            </a>
          </TableCell>
          <TableCell className="text-sm">{formatRelativeTime(user.created_at)}</TableCell>
          <TableCell className="font-mono text-sm">
            {formatMicrodollars(user.total_microdollars_acquired)}
          </TableCell>
          <TableCell className="font-mono text-sm">
            {formatMicrodollars(user.microdollars_used)}
          </TableCell>
          <TableCell>
            {isBlockedAccount(user) ? (
              <Badge variant="destructive">Blocked</Badge>
            ) : (
              <Badge variant="default" className="bg-green-600">
                Active
              </Badge>
            )}
          </TableCell>
        </TableRow>
      ))}
    </>
  );
}
