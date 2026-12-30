'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import AdminPage from '../components/AdminPage';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { SortableButton } from '../components/SortableButton';
import { useAdminCreditManagementPermission } from '@/app/admin/useAdminCreditManagementPermission';
import {
  AlertCircle,
  ArrowUpCircle,
  ChevronLeft,
  Check,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Loader2,
  Plus,
  RefreshCcw,
  UserPlus,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type { ContributorChampionTier } from '@kilocode/db/schema-types';
import {
  CONTRIBUTOR_TIER_ORDER,
  CONTRIBUTOR_TIER_VALUES,
  parseContributorTier,
  TIER_CREDIT_USD,
  type DrillInWindow,
} from '@/lib/contributor-champions/constants';
import { partitionContributorLeaderboard } from '@/lib/contributor-champions/leaderboard';
import { useDebouncedValue } from '@/components/organizations/guardrails/mcp-and-skills/use-debounced-value';

type ContributorTier = ContributorChampionTier;

const PAGE_SIZE = 10;

const creditManagerRequirementNote =
  'Read-only: the credit manager permission is required to enroll or upgrade contributors.';

const breadcrumbs = (
  <>
    <BreadcrumbItem>
      <BreadcrumbPage>Contributor Champions</BreadcrumbPage>
    </BreadcrumbItem>
  </>
);

type DrillInState = {
  contributorId: string;
  githubLogin: string;
  window: DrillInWindow;
};

type EnrollmentState = {
  contributorId: string;
  githubLogin: string;
  tier: ContributorTier;
};

type UpgradeState = {
  contributorId: string;
  githubLogin: string;
  currentTier: ContributorTier;
  newTier: ContributorTier;
};

type SortConfig<T extends string> = {
  field: T;
  direction: 'asc' | 'desc';
} | null;

type EnrolledSortField =
  | 'githubLogin'
  | 'email'
  | 'contributionsAllTime'
  | 'contributions30d'
  | 'enrolledTier'
  | 'enrolledAt';

type ReviewSortField =
  | 'githubLogin'
  | 'email'
  | 'contributionsAllTime'
  | 'contributions30d'
  | 'tier';

const KILO_ACCOUNT_FILTERS = ['all', 'yes', 'no'] as const;
type KiloAccountFilter = (typeof KILO_ACCOUNT_FILTERS)[number];

function parseKiloAccountFilter(value: string): KiloAccountFilter {
  if (value === 'all' || value === 'yes' || value === 'no') return value;
  return 'all';
}

type EnrolledFilters = {
  githubLogin: string;
  email: string;
  enrolledTier: string;
  hasKiloAccount: KiloAccountFilter;
};

type ReviewFilters = {
  githubLogin: string;
  email: string;
  tier: string;
  hasKiloAccount: KiloAccountFilter;
};

type LeaderboardRow = {
  contributorId: string;
  githubLogin: string;
  githubProfileUrl: string;
  email: string | null;
  linkedUserId: string | null;
  linkedUserName: string | null;
  contributionsAllTime: number;
  contributions30d: number;
  contributions90d: number;
  suggestedTier: ContributorTier | null;
  selectedTier: ContributorTier | null;
  enrolledTier: ContributorTier | null;
  enrolledAt: string | null;
  creditAmountUsd: number | null;
  creditsLastGrantedAt: string | null;
  linkedKiloUserId: string | null;
  hasGithubIntegration: boolean;
};

type IndexedLeaderboardRow = {
  row: LeaderboardRow;
  githubLoginLower: string;
  emailLower: string;
  effectiveTier: ContributorTier | null;
};

function indexLeaderboardRows(rows: LeaderboardRow[]): IndexedLeaderboardRow[] {
  return rows.map(row => ({
    row,
    githubLoginLower: row.githubLogin.toLowerCase(),
    emailLower: (row.email ?? '').toLowerCase(),
    effectiveTier: row.selectedTier ?? row.suggestedTier,
  }));
}

function tierCreditDisplay(tier: ContributorTier): string {
  const usd = TIER_CREDIT_USD[tier];
  return usd > 0 ? `$${usd}/month in Kilo Credits` : 'No monthly credits';
}

function higherTiersFor(current: ContributorTier): ContributorTier[] {
  return CONTRIBUTOR_TIER_VALUES.filter(
    t => CONTRIBUTOR_TIER_ORDER[t] > CONTRIBUTOR_TIER_ORDER[current]
  );
}

function TierDisplay({ tier }: { tier: ContributorTier | null }) {
  if (!tier) {
    return <span className="text-muted-foreground">—</span>;
  }

  return <Badge variant="outline">{tier}</Badge>;
}

function ContributionCountButton({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <Button variant="link" className="h-auto p-0" onClick={onClick}>
      {count}
    </Button>
  );
}

function EmailCell({
  email,
  linkedUserId,
  linkedUserName,
}: {
  email: string | null;
  linkedUserId: string | null;
  linkedUserName: string | null;
}) {
  if (linkedUserId) {
    return (
      <Link href={`/admin/users/${encodeURIComponent(linkedUserId)}`} className="hover:underline">
        {email ?? linkedUserName ?? 'Linked Kilo account'}
      </Link>
    );
  }

  return (
    <div className="flex items-center gap-1.5">
      <span>{email ?? '—'}</span>
      <Tooltip>
        <TooltipTrigger asChild>
          <AlertCircle className="text-muted-foreground h-4 w-4 shrink-0" />
        </TooltipTrigger>
        <TooltipContent>No Kilo account</TooltipContent>
      </Tooltip>
    </div>
  );
}

function matchesKiloAccount(linkedUserId: string | null, filter: KiloAccountFilter): boolean {
  if (filter === 'all') return true;
  return filter === 'yes' ? linkedUserId !== null : linkedUserId === null;
}

function TablePagination({
  page,
  totalPages,
  total,
  onPageChange,
}: {
  page: number;
  totalPages: number;
  total: number;
  onPageChange: (page: number) => void;
}) {
  const startItem = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const endItem = Math.min(page * PAGE_SIZE, total);
  const hasPrev = page > 1;
  const hasNext = page < totalPages;

  return (
    <div className="flex items-center justify-between px-2 py-3">
      <div className="flex items-center justify-center text-sm font-medium whitespace-nowrap">
        Showing {startItem}–{endItem} of {total}
      </div>
      <div className="flex items-center space-x-2">
        <p className="text-sm font-medium">
          Page {page} of {totalPages || 1}
        </p>
        <Button
          variant="outline"
          className="hidden h-8 w-8 p-0 lg:flex"
          onClick={() => onPageChange(1)}
          disabled={!hasPrev}
        >
          <span className="sr-only">Go to first page</span>
          <ChevronsLeft className="h-4 w-4" />
        </Button>
        <Button
          variant="outline"
          className="h-8 w-8 p-0"
          onClick={() => onPageChange(page - 1)}
          disabled={!hasPrev}
        >
          <span className="sr-only">Go to previous page</span>
          <ChevronLeft className="h-4 w-4" />
        </Button>
        <Button
          variant="outline"
          className="h-8 w-8 p-0"
          onClick={() => onPageChange(page + 1)}
          disabled={!hasNext}
        >
          <span className="sr-only">Go to next page</span>
          <ChevronRight className="h-4 w-4" />
        </Button>
        <Button
          variant="outline"
          className="hidden h-8 w-8 p-0 lg:flex"
          onClick={() => onPageChange(totalPages)}
          disabled={!hasNext}
        >
          <span className="sr-only">Go to last page</span>
          <ChevronsRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

function useTableSort<T extends string>(defaultField?: T, defaultDirection?: 'asc' | 'desc') {
  const [sortConfig, setSortConfig] = useState<SortConfig<T>>(
    defaultField ? { field: defaultField, direction: defaultDirection ?? 'desc' } : null
  );

  const onSort = useCallback((field: T) => {
    setSortConfig(prev => {
      if (!prev || prev.field !== field) return { field, direction: 'desc' };
      return { field, direction: prev.direction === 'desc' ? 'asc' : 'desc' };
    });
  }, []);

  return { sortConfig, onSort };
}

function matchesLowerContains(valueLower: string, filterLower: string): boolean {
  if (!filterLower) return true;
  return valueLower.includes(filterLower);
}

function compareValues(
  a: string | number | null | undefined,
  b: string | number | null | undefined,
  direction: 'asc' | 'desc'
): number {
  const aVal = a ?? '';
  const bVal = b ?? '';
  const cmp = aVal < bVal ? -1 : aVal > bVal ? 1 : 0;
  return direction === 'asc' ? cmp : -cmp;
}

function sortRows<T>(
  rows: T[],
  sortConfig: SortConfig<string>,
  accessor: (row: T, field: string) => string | number | null | undefined
): T[] {
  if (!sortConfig) return rows;
  return [...rows].sort((a, b) =>
    compareValues(
      accessor(a, sortConfig.field),
      accessor(b, sortConfig.field),
      sortConfig.direction
    )
  );
}

function paginateRows<T>(rows: T[], page: number): T[] {
  const start = (page - 1) * PAGE_SIZE;
  return rows.slice(start, start + PAGE_SIZE);
}

export default function ContributorChampionsAdminPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  // Enrollment and tier upgrades grant Kilo Credits, so the write controls
  // require the credit manager permission like the other admin grant surfaces.
  // While the permission query resolves, the operator counts as unprivileged
  // and every write control stays disabled.
  const { canManageCredits, isPermissionResolved } = useAdminCreditManagementPermission();
  const canManageContributorCredits = isPermissionResolved && canManageCredits;

  const [drillInState, setDrillInState] = useState<DrillInState | null>(null);
  const [enrollmentState, setEnrollmentState] = useState<EnrollmentState | null>(null);
  const [upgradeState, setUpgradeState] = useState<UpgradeState | null>(null);
  const [upgradeSelections, setUpgradeSelections] = useState<Record<string, ContributorTier>>({});
  const [enrolledPage, setEnrolledPage] = useState(1);
  const [enrolledFilters, setEnrolledFilters] = useState<EnrolledFilters>({
    githubLogin: '',
    email: '',
    enrolledTier: '',
    hasKiloAccount: 'all',
  });
  const enrolledSort = useTableSort<EnrolledSortField>('contributionsAllTime');

  const [reviewPage, setReviewPage] = useState(1);
  const [reviewFilters, setReviewFilters] = useState<ReviewFilters>({
    githubLogin: '',
    email: '',
    tier: '',
    hasKiloAccount: 'all',
  });
  const reviewSort = useTableSort<ReviewSortField>('contributionsAllTime');

  const [manualEnrollOpen, setManualEnrollOpen] = useState(false);
  const [manualEmail, setManualEmail] = useState('');
  const [manualGithub, setManualGithub] = useState('');
  const [manualTier, setManualTier] = useState<ContributorTier>('contributor');
  const [selectedKiloUser, setSelectedKiloUser] = useState<{
    userId: string;
    email: string;
    name: string | null;
  } | null>(null);

  const leaderboardQuery = useQuery(trpc.admin.contributorChampions.leaderboard.queryOptions());

  const drillInQuery = useQuery({
    ...trpc.admin.contributorChampions.contributionDrillIn.queryOptions({
      contributorId: drillInState?.contributorId ?? '',
      window: drillInState?.window ?? 'all_time',
    }),
    enabled: drillInState !== null,
  });

  const trimmedManualEmail = manualEmail.trim();
  const debouncedManualEmail = useDebouncedValue(trimmedManualEmail, 300);
  const isManualEmailDebouncing = debouncedManualEmail !== trimmedManualEmail;

  const userSearchResults = useQuery({
    ...trpc.admin.contributorChampions.searchKiloUsers.queryOptions({
      query: debouncedManualEmail,
    }),
    enabled:
      debouncedManualEmail.length >= 2 && trimmedManualEmail.length >= 2 && !selectedKiloUser,
  });

  const manualEnrollMutation = useMutation(
    trpc.admin.contributorChampions.manualEnroll.mutationOptions({
      onSuccess: () => {
        toast.success('Contributor manually enrolled');
        setManualEnrollOpen(false);
        setManualEmail('');
        setManualGithub('');
        setManualTier('contributor');
        setSelectedKiloUser(null);
        refreshContributorQueries();
      },
      onError: error => {
        toast.error(`Failed to enroll: ${error.message}`);
      },
    })
  );

  const refreshContributorQueries = () => {
    void queryClient.invalidateQueries({
      queryKey: trpc.admin.contributorChampions.leaderboard.queryKey(),
    });
  };

  const setSelectedTierMutation = useMutation(
    trpc.admin.contributorChampions.setSelectedTier.mutationOptions({
      onSuccess: (_result, variables: { contributorId: string; selectedTier: ContributorTier }) => {
        queryClient.setQueryData<LeaderboardRow[]>(
          trpc.admin.contributorChampions.leaderboard.queryKey(),
          previous => {
            if (!previous) return previous;
            const index = previous.findIndex(row => row.contributorId === variables.contributorId);
            if (index === -1) return previous;
            if (previous[index].selectedTier === variables.selectedTier) return previous;
            const next = previous.slice();
            next[index] = { ...previous[index], selectedTier: variables.selectedTier };
            return next;
          }
        );
      },
      onError: (error: { message: string }) => {
        toast.error(`Failed to update tier: ${error.message}`);
      },
    })
  );

  const enrollMutation = useMutation(
    trpc.admin.contributorChampions.enroll.mutationOptions({
      onSuccess: () => {
        toast.success('Contributor enrolled');
        setEnrollmentState(null);
        refreshContributorQueries();
      },
      onError: (error: { message: string }) => {
        toast.error(`Failed to enroll contributor: ${error.message}`);
      },
    })
  );

  const upgradeMutation = useMutation(
    trpc.admin.contributorChampions.upgradeTier.mutationOptions({
      onSuccess: result => {
        const creditMsg =
          result.creditGrantedUsd > 0
            ? ` — $${result.creditGrantedUsd} top-up credit granted`
            : result.creditPendingUsd > 0
              ? ` — credit pending (no linked account)`
              : '';
        toast.success(`Upgraded to ${result.upgradedTier}${creditMsg}`);
        setUpgradeState(null);
        setUpgradeSelections({});
        refreshContributorQueries();
      },
      onError: (error: { message: string }) => {
        toast.error(`Failed to upgrade tier: ${error.message}`);
      },
    })
  );

  const syncMutation = useMutation(
    trpc.admin.contributorChampions.syncNow.mutationOptions({
      onSuccess: () => {
        toast.success('Contributor data synced');
        refreshContributorQueries();
      },
      onError: (error: { message: string }) => {
        toast.error(`Sync failed: ${error.message}`);
      },
    })
  );

  const isLoadingTables = leaderboardQuery.isLoading;

  const { enrolled: enrolledRows, reviewQueue: reviewRows } = useMemo(
    () => partitionContributorLeaderboard(leaderboardQuery.data ?? []),
    [leaderboardQuery.data]
  );

  const enrolledIndexed = useMemo(() => indexLeaderboardRows(enrolledRows), [enrolledRows]);
  const reviewIndexed = useMemo(() => indexLeaderboardRows(reviewRows), [reviewRows]);

  const enrolledSorted = useMemo(
    () =>
      sortRows(enrolledIndexed, enrolledSort.sortConfig, (item, field) => {
        switch (field as EnrolledSortField) {
          case 'githubLogin':
            return item.githubLoginLower;
          case 'email':
            return item.emailLower;
          case 'contributionsAllTime':
            return item.row.contributionsAllTime;
          case 'contributions30d':
            return item.row.contributions30d;
          case 'enrolledTier':
            return item.row.enrolledTier ?? '';
          case 'enrolledAt':
            return item.row.enrolledAt ?? '';
          default:
            return '';
        }
      }),
    [enrolledIndexed, enrolledSort.sortConfig]
  );

  const enrolledFiltered = useMemo(() => {
    const githubFilter = enrolledFilters.githubLogin.toLowerCase();
    const emailFilter = enrolledFilters.email.toLowerCase();
    const { enrolledTier, hasKiloAccount } = enrolledFilters;
    if (!githubFilter && !emailFilter && enrolledTier === '' && hasKiloAccount === 'all') {
      return enrolledSorted;
    }
    return enrolledSorted.filter(
      item =>
        matchesLowerContains(item.githubLoginLower, githubFilter) &&
        matchesLowerContains(item.emailLower, emailFilter) &&
        (enrolledTier === '' || item.row.enrolledTier === enrolledTier) &&
        matchesKiloAccount(item.row.linkedUserId, hasKiloAccount)
    );
  }, [enrolledSorted, enrolledFilters]);

  const enrolledTotalPages = Math.max(1, Math.ceil(enrolledFiltered.length / PAGE_SIZE));
  const enrolledEffectivePage = Math.min(enrolledPage, enrolledTotalPages);
  const enrolledPageRows = useMemo(
    () => paginateRows(enrolledFiltered, enrolledEffectivePage).map(item => item.row),
    [enrolledFiltered, enrolledEffectivePage]
  );

  useEffect(() => {
    setEnrolledPage(1);
  }, [enrolledFilters, enrolledSort.sortConfig]);

  useEffect(() => {
    setEnrolledPage(page => Math.min(page, enrolledTotalPages));
  }, [enrolledTotalPages]);

  const reviewSorted = useMemo(
    () =>
      sortRows(reviewIndexed, reviewSort.sortConfig, (item, field) => {
        switch (field as ReviewSortField) {
          case 'githubLogin':
            return item.githubLoginLower;
          case 'email':
            return item.emailLower;
          case 'contributionsAllTime':
            return item.row.contributionsAllTime;
          case 'contributions30d':
            return item.row.contributions30d;
          case 'tier':
            return item.effectiveTier ?? '';
          default:
            return '';
        }
      }),
    [reviewIndexed, reviewSort.sortConfig]
  );

  const reviewFiltered = useMemo(() => {
    const githubFilter = reviewFilters.githubLogin.toLowerCase();
    const emailFilter = reviewFilters.email.toLowerCase();
    const { tier, hasKiloAccount } = reviewFilters;
    if (!githubFilter && !emailFilter && tier === '' && hasKiloAccount === 'all') {
      return reviewSorted;
    }
    return reviewSorted.filter(
      item =>
        matchesLowerContains(item.githubLoginLower, githubFilter) &&
        matchesLowerContains(item.emailLower, emailFilter) &&
        (tier === '' || item.effectiveTier === tier) &&
        matchesKiloAccount(item.row.linkedUserId, hasKiloAccount)
    );
  }, [reviewSorted, reviewFilters]);

  const reviewTotalPages = Math.max(1, Math.ceil(reviewFiltered.length / PAGE_SIZE));
  const reviewEffectivePage = Math.min(reviewPage, reviewTotalPages);
  const reviewPageRows = useMemo(
    () => paginateRows(reviewFiltered, reviewEffectivePage).map(item => item.row),
    [reviewFiltered, reviewEffectivePage]
  );

  useEffect(() => {
    setReviewPage(1);
  }, [reviewFilters, reviewSort.sortConfig]);

  useEffect(() => {
    setReviewPage(page => Math.min(page, reviewTotalPages));
  }, [reviewTotalPages]);

  return (
    <AdminPage
      breadcrumbs={breadcrumbs}
      buttons={
        <Button
          variant="outline"
          size="sm"
          disabled={syncMutation.isPending}
          onClick={() => syncMutation.mutate()}
        >
          {syncMutation.isPending ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <RefreshCcw className="mr-2 h-4 w-4" />
          )}
          Sync now
        </Button>
      }
    >
      <div className="flex min-w-0 w-full flex-col gap-8">
        {syncMutation.isPending ? (
          <div className="bg-muted text-muted-foreground flex items-center gap-2 rounded-md border px-3 py-2 text-sm">
            <Loader2 className="h-4 w-4 animate-spin" />
            Syncing contributors from merged PRs...
          </div>
        ) : null}

        {/* ── Enrolled section (moved above Review Queue) ── */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-2xl font-bold">Enrolled</h2>
            <div className="flex items-center gap-3">
              <p className="text-muted-foreground text-sm">Official contributor champions</p>
              <Button
                variant="outline"
                size="sm"
                disabled={!canManageContributorCredits}
                onClick={() => setManualEnrollOpen(true)}
                title={canManageContributorCredits ? undefined : creditManagerRequirementNote}
              >
                <UserPlus className="mr-2 h-4 w-4" />
                Manual enroll
              </Button>
            </div>
          </div>

          {!canManageContributorCredits ? (
            <p className="text-muted-foreground text-sm">{creditManagerRequirementNote}</p>
          ) : null}

          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1">
              <label className="text-muted-foreground text-xs">GitHub</label>
              <Input
                placeholder="Filter GitHub…"
                className="h-8 w-[160px]"
                value={enrolledFilters.githubLogin}
                onChange={e =>
                  setEnrolledFilters(prev => ({ ...prev, githubLogin: e.target.value }))
                }
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-muted-foreground text-xs">Email</label>
              <Input
                placeholder="Filter email…"
                className="h-8 w-[200px]"
                value={enrolledFilters.email}
                onChange={e => setEnrolledFilters(prev => ({ ...prev, email: e.target.value }))}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-muted-foreground text-xs">Tier</label>
              <Select
                value={enrolledFilters.enrolledTier || '__all__'}
                onValueChange={value =>
                  setEnrolledFilters(prev => ({
                    ...prev,
                    enrolledTier: value === '__all__' ? '' : value,
                  }))
                }
              >
                <SelectTrigger className="h-8 w-[160px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__all__">All tiers</SelectItem>
                  {CONTRIBUTOR_TIER_VALUES.map(tier => (
                    <SelectItem key={tier} value={tier}>
                      {tier}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-muted-foreground text-xs">Kilo account</label>
              <Select
                value={enrolledFilters.hasKiloAccount}
                onValueChange={value =>
                  setEnrolledFilters(prev => ({
                    ...prev,
                    hasKiloAccount: parseKiloAccountFilter(value),
                  }))
                }
              >
                <SelectTrigger className="h-8 w-[140px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All</SelectItem>
                  <SelectItem value="yes">Has account</SelectItem>
                  <SelectItem value="no">No account</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>
                    <SortableButton
                      field="githubLogin"
                      sortConfig={enrolledSort.sortConfig}
                      onSort={enrolledSort.onSort}
                    >
                      GitHub
                    </SortableButton>
                  </TableHead>
                  <TableHead>
                    <SortableButton
                      field="email"
                      sortConfig={enrolledSort.sortConfig}
                      onSort={enrolledSort.onSort}
                    >
                      Email
                    </SortableButton>
                  </TableHead>
                  <TableHead>
                    <SortableButton
                      field="contributionsAllTime"
                      sortConfig={enrolledSort.sortConfig}
                      onSort={enrolledSort.onSort}
                    >
                      All-time
                    </SortableButton>
                  </TableHead>
                  <TableHead>
                    <SortableButton
                      field="contributions30d"
                      sortConfig={enrolledSort.sortConfig}
                      onSort={enrolledSort.onSort}
                    >
                      30-day
                    </SortableButton>
                  </TableHead>
                  <TableHead>
                    <SortableButton
                      field="enrolledTier"
                      sortConfig={enrolledSort.sortConfig}
                      onSort={enrolledSort.onSort}
                    >
                      Tier
                    </SortableButton>
                  </TableHead>
                  <TableHead>
                    <SortableButton
                      field="enrolledAt"
                      sortConfig={enrolledSort.sortConfig}
                      onSort={enrolledSort.onSort}
                    >
                      Enrolled At
                    </SortableButton>
                  </TableHead>
                  <TableHead>Credits/mo</TableHead>
                  <TableHead>Last Grant</TableHead>
                  <TableHead>GH Integration</TableHead>
                  <TableHead className="text-right">Upgrade</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoadingTables ? (
                  <TableRow>
                    <TableCell colSpan={10} className="py-8 text-center">
                      <Loader2 className="mx-auto h-4 w-4 animate-spin" />
                    </TableCell>
                  </TableRow>
                ) : enrolledPageRows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={10} className="text-muted-foreground py-8 text-center">
                      No enrolled contributors.
                    </TableCell>
                  </TableRow>
                ) : (
                  enrolledPageRows.map(row => (
                    <TableRow key={row.contributorId}>
                      <TableCell className="font-medium">
                        <a
                          href={row.githubProfileUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="hover:underline"
                        >
                          @{row.githubLogin}
                        </a>
                      </TableCell>
                      <TableCell>
                        <EmailCell
                          email={row.email}
                          linkedUserId={row.linkedUserId}
                          linkedUserName={row.linkedUserName}
                        />
                      </TableCell>
                      <TableCell>
                        <ContributionCountButton
                          count={row.contributionsAllTime}
                          onClick={() =>
                            setDrillInState({
                              contributorId: row.contributorId,
                              githubLogin: row.githubLogin,
                              window: 'all_time',
                            })
                          }
                        />
                      </TableCell>
                      <TableCell>
                        <ContributionCountButton
                          count={row.contributions30d}
                          onClick={() =>
                            setDrillInState({
                              contributorId: row.contributorId,
                              githubLogin: row.githubLogin,
                              window: 'rolling_30_days',
                            })
                          }
                        />
                      </TableCell>
                      <TableCell>
                        <TierDisplay tier={row.enrolledTier} />
                      </TableCell>
                      <TableCell>
                        {row.enrolledAt ? new Date(row.enrolledAt).toLocaleString() : '—'}
                      </TableCell>
                      <TableCell>{row.creditAmountUsd ? `$${row.creditAmountUsd}` : '—'}</TableCell>
                      <TableCell>
                        {row.creditsLastGrantedAt
                          ? new Date(row.creditsLastGrantedAt).toLocaleString()
                          : 'Never'}
                      </TableCell>
                      <TableCell>
                        {row.hasGithubIntegration ? (
                          <Check className="h-4 w-4 text-green-500" />
                        ) : (
                          <X className="text-muted-foreground h-4 w-4" />
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {row.enrolledTier && higherTiersFor(row.enrolledTier).length > 0 ? (
                          <div className="flex items-center justify-end gap-1">
                            <Select
                              value={upgradeSelections[row.contributorId] ?? '__none__'}
                              disabled={!canManageContributorCredits}
                              onValueChange={value => {
                                const parsed = parseContributorTier(value);
                                if (!parsed) return;
                                setUpgradeSelections(prev => ({
                                  ...prev,
                                  [row.contributorId]: parsed,
                                }));
                              }}
                            >
                              <SelectTrigger
                                className="h-8 w-[130px]"
                                title={
                                  canManageContributorCredits
                                    ? undefined
                                    : creditManagerRequirementNote
                                }
                              >
                                <SelectValue placeholder="Upgrade to…" />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="__none__" disabled>
                                  Upgrade to…
                                </SelectItem>
                                {higherTiersFor(row.enrolledTier).map(tier => (
                                  <SelectItem key={tier} value={tier}>
                                    {tier}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <Button
                              variant="outline"
                              size="icon"
                              className="h-8 w-8"
                              aria-label="Apply selected tier upgrade"
                              disabled={
                                !canManageContributorCredits ||
                                !upgradeSelections[row.contributorId] ||
                                upgradeMutation.isPending
                              }
                              onClick={() => {
                                const newTier = upgradeSelections[row.contributorId];
                                if (!newTier || !row.enrolledTier) return;
                                setUpgradeState({
                                  contributorId: row.contributorId,
                                  githubLogin: row.githubLogin,
                                  currentTier: row.enrolledTier,
                                  newTier,
                                });
                              }}
                              title={
                                !canManageContributorCredits
                                  ? creditManagerRequirementNote
                                  : upgradeSelections[row.contributorId]
                                    ? `Upgrade to ${upgradeSelections[row.contributorId]}`
                                    : 'Select a tier to upgrade to'
                              }
                            >
                              <ArrowUpCircle className="h-4 w-4" />
                            </Button>
                          </div>
                        ) : (
                          <span className="text-muted-foreground text-xs">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            {!isLoadingTables && enrolledFiltered.length > 0 ? (
              <TablePagination
                page={enrolledEffectivePage}
                totalPages={enrolledTotalPages}
                total={enrolledFiltered.length}
                onPageChange={setEnrolledPage}
              />
            ) : null}
          </div>
        </section>

        {/* ── Review Queue section ── */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-2xl font-bold">Review Queue</h2>
            <p className="text-muted-foreground text-sm">Pending candidates to enroll</p>
          </div>

          {!canManageContributorCredits ? (
            <p className="text-muted-foreground text-sm">{creditManagerRequirementNote}</p>
          ) : null}

          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1">
              <label className="text-muted-foreground text-xs">GitHub</label>
              <Input
                placeholder="Filter GitHub…"
                className="h-8 w-[160px]"
                value={reviewFilters.githubLogin}
                onChange={e => setReviewFilters(prev => ({ ...prev, githubLogin: e.target.value }))}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-muted-foreground text-xs">Email</label>
              <Input
                placeholder="Filter email…"
                className="h-8 w-[200px]"
                value={reviewFilters.email}
                onChange={e => setReviewFilters(prev => ({ ...prev, email: e.target.value }))}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-muted-foreground text-xs">Tier</label>
              <Select
                value={reviewFilters.tier || '__all__'}
                onValueChange={value =>
                  setReviewFilters(prev => ({
                    ...prev,
                    tier: value === '__all__' ? '' : value,
                  }))
                }
              >
                <SelectTrigger className="h-8 w-[160px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__all__">All tiers</SelectItem>
                  {CONTRIBUTOR_TIER_VALUES.map(tier => (
                    <SelectItem key={tier} value={tier}>
                      {tier}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-muted-foreground text-xs">Kilo account</label>
              <Select
                value={reviewFilters.hasKiloAccount}
                onValueChange={value =>
                  setReviewFilters(prev => ({
                    ...prev,
                    hasKiloAccount: parseKiloAccountFilter(value),
                  }))
                }
              >
                <SelectTrigger className="h-8 w-[140px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All</SelectItem>
                  <SelectItem value="yes">Has account</SelectItem>
                  <SelectItem value="no">No account</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>
                    <SortableButton
                      field="githubLogin"
                      sortConfig={reviewSort.sortConfig}
                      onSort={reviewSort.onSort}
                    >
                      GitHub
                    </SortableButton>
                  </TableHead>
                  <TableHead>
                    <SortableButton
                      field="email"
                      sortConfig={reviewSort.sortConfig}
                      onSort={reviewSort.onSort}
                    >
                      Email
                    </SortableButton>
                  </TableHead>
                  <TableHead>
                    <SortableButton
                      field="contributionsAllTime"
                      sortConfig={reviewSort.sortConfig}
                      onSort={reviewSort.onSort}
                    >
                      All-time
                    </SortableButton>
                  </TableHead>
                  <TableHead>
                    <SortableButton
                      field="contributions30d"
                      sortConfig={reviewSort.sortConfig}
                      onSort={reviewSort.onSort}
                    >
                      30-day
                    </SortableButton>
                  </TableHead>
                  <TableHead>
                    <SortableButton
                      field="tier"
                      sortConfig={reviewSort.sortConfig}
                      onSort={reviewSort.onSort}
                    >
                      Tier
                    </SortableButton>
                  </TableHead>
                  <TableHead>GH Integration</TableHead>
                  <TableHead className="text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoadingTables ? (
                  <TableRow>
                    <TableCell colSpan={7} className="py-8 text-center">
                      <Loader2 className="mx-auto h-4 w-4 animate-spin" />
                    </TableCell>
                  </TableRow>
                ) : reviewPageRows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className="text-muted-foreground py-8 text-center">
                      No pending contributors.
                    </TableCell>
                  </TableRow>
                ) : (
                  reviewPageRows.map(row => {
                    const effectiveTier = row.selectedTier ?? row.suggestedTier;

                    return (
                      <TableRow key={row.contributorId}>
                        <TableCell className="font-medium">
                          <a
                            href={row.githubProfileUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="hover:underline"
                          >
                            @{row.githubLogin}
                          </a>
                        </TableCell>
                        <TableCell>
                          <EmailCell
                            email={row.email}
                            linkedUserId={row.linkedUserId}
                            linkedUserName={row.linkedUserName}
                          />
                        </TableCell>
                        <TableCell>
                          <ContributionCountButton
                            count={row.contributionsAllTime}
                            onClick={() =>
                              setDrillInState({
                                contributorId: row.contributorId,
                                githubLogin: row.githubLogin,
                                window: 'all_time',
                              })
                            }
                          />
                        </TableCell>
                        <TableCell>
                          <ContributionCountButton
                            count={row.contributions30d}
                            onClick={() =>
                              setDrillInState({
                                contributorId: row.contributorId,
                                githubLogin: row.githubLogin,
                                window: 'rolling_30_days',
                              })
                            }
                          />
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-1">
                            <Select
                              value={effectiveTier ?? '__none__'}
                              onValueChange={nextValue => {
                                const parsed = parseContributorTier(nextValue);
                                if (!parsed) return;
                                setSelectedTierMutation.mutate({
                                  contributorId: row.contributorId,
                                  selectedTier: parsed,
                                });
                              }}
                            >
                              <SelectTrigger className="w-[160px]">
                                <SelectValue placeholder="Choose tier" />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="__none__" disabled>
                                  Choose tier…
                                </SelectItem>
                                {CONTRIBUTOR_TIER_VALUES.map(tier => (
                                  <SelectItem key={tier} value={tier}>
                                    {tier}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            {effectiveTier ? (
                              <span className="text-muted-foreground text-xs">
                                →{' '}
                                {TIER_CREDIT_USD[effectiveTier] > 0
                                  ? `$${TIER_CREDIT_USD[effectiveTier]}/mo`
                                  : 'no credits'}
                              </span>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell>
                          {row.hasGithubIntegration ? (
                            <Check className="h-4 w-4 text-green-500" />
                          ) : (
                            <X className="text-muted-foreground h-4 w-4" />
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            size="icon"
                            className="bg-green-600 hover:bg-green-700"
                            aria-label="Enroll contributor"
                            disabled={
                              !canManageContributorCredits ||
                              !effectiveTier ||
                              enrollMutation.isPending
                            }
                            onClick={() => {
                              if (!effectiveTier) return;
                              setEnrollmentState({
                                contributorId: row.contributorId,
                                githubLogin: row.githubLogin,
                                tier: effectiveTier,
                              });
                            }}
                            title={
                              !canManageContributorCredits
                                ? creditManagerRequirementNote
                                : effectiveTier
                                  ? `Add contributor as ${effectiveTier}`
                                  : 'Select a tier before enrolling'
                            }
                          >
                            <Plus className="h-4 w-4" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
            {!isLoadingTables && reviewFiltered.length > 0 ? (
              <TablePagination
                page={reviewEffectivePage}
                totalPages={reviewTotalPages}
                total={reviewFiltered.length}
                onPageChange={setReviewPage}
              />
            ) : null}
          </div>
        </section>
      </div>

      <Dialog open={drillInState !== null} onOpenChange={open => !open && setDrillInState(null)}>
        <DialogContent className="max-h-[80vh] max-w-4xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              Contributions for @{drillInState?.githubLogin}{' '}
              {drillInState?.window === 'all_time' ? '(All-time)' : '(Rolling 30 days)'}
            </DialogTitle>
            <DialogDescription>
              Full contribution rows for the selected contributor and time window.
            </DialogDescription>
          </DialogHeader>

          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Repo</TableHead>
                  <TableHead>PR</TableHead>
                  <TableHead>Title</TableHead>
                  <TableHead>Author</TableHead>
                  <TableHead>Email</TableHead>
                  <TableHead>Merged At</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {drillInQuery.isLoading ? (
                  <TableRow>
                    <TableCell colSpan={6} className="py-8 text-center">
                      <Loader2 className="mx-auto h-4 w-4 animate-spin" />
                    </TableCell>
                  </TableRow>
                ) : drillInQuery.data && drillInQuery.data.length > 0 ? (
                  drillInQuery.data.map(item => (
                    <TableRow key={item.eventId}>
                      <TableCell>{item.repoFullName}</TableCell>
                      <TableCell>
                        <a
                          href={item.githubPrUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="underline"
                        >
                          #{item.githubPrNumber}
                        </a>
                      </TableCell>
                      <TableCell className="max-w-[360px] truncate" title={item.githubPrTitle}>
                        {item.githubPrTitle}
                      </TableCell>
                      <TableCell>@{item.githubAuthorLogin}</TableCell>
                      <TableCell>{item.githubAuthorEmail ?? '—'}</TableCell>
                      <TableCell>{new Date(item.mergedAt).toLocaleString()}</TableCell>
                    </TableRow>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={6} className="text-muted-foreground py-8 text-center">
                      No contributions found for this window.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={enrollmentState !== null}
        onOpenChange={open => !open && setEnrollmentState(null)}
      >
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>Confirm enrollment</DialogTitle>
            <DialogDescription>
              Enroll @{enrollmentState?.githubLogin} as <b>{enrollmentState?.tier}</b>.
            </DialogDescription>
          </DialogHeader>

          {enrollmentState ? (
            <div className="space-y-2 text-sm">
              <p>
                <b className="capitalize">{enrollmentState.tier}</b> tier:{' '}
                {tierCreditDisplay(enrollmentState.tier)}
                {enrollmentState.tier !== 'contributor' ? ', renewing every 30 days' : ''}
              </p>
              {(() => {
                const matchedRow = reviewRows.find(
                  r => r.contributorId === enrollmentState.contributorId
                );
                if (
                  enrollmentState.tier !== 'contributor' &&
                  (!matchedRow || !matchedRow.linkedUserId)
                ) {
                  return (
                    <p className="text-yellow-500">
                      ⚠️ No linked Kilo account found. Credits cannot be granted until the
                      contributor has a Kilo account with a matching email.
                    </p>
                  );
                }
                return null;
              })()}
              <p className="text-muted-foreground text-xs">
                Contributors are auto-upgraded when they reach 5 PRs (→ Ambassador) or 15 PRs (→
                Champion).
              </p>
            </div>
          ) : null}

          <DialogFooter>
            <DialogClose asChild>
              <Button variant="secondary" disabled={enrollMutation.isPending}>
                Cancel
              </Button>
            </DialogClose>
            <Button
              disabled={
                !canManageContributorCredits || enrollMutation.isPending || enrollmentState === null
              }
              onClick={() => {
                if (!enrollmentState) return;
                enrollMutation.mutate({
                  contributorId: enrollmentState.contributorId,
                  tier: enrollmentState.tier,
                });
              }}
            >
              {enrollMutation.isPending ? 'Enrolling...' : 'Confirm enrollment'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={upgradeState !== null}
        onOpenChange={open => {
          if (!open) {
            if (upgradeState) {
              setUpgradeSelections(prev => {
                const next = { ...prev };
                delete next[upgradeState.contributorId];
                return next;
              });
            }
            setUpgradeState(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>Confirm tier upgrade</DialogTitle>
            <DialogDescription>
              Upgrade @{upgradeState?.githubLogin} from <b>{upgradeState?.currentTier}</b> to{' '}
              <b>{upgradeState?.newTier}</b>.
            </DialogDescription>
          </DialogHeader>

          {upgradeState ? (
            <div className="space-y-2 text-sm">
              <p>
                Immediate top-up:{' '}
                <b>
                  $
                  {TIER_CREDIT_USD[upgradeState.newTier] -
                    TIER_CREDIT_USD[upgradeState.currentTier]}{' '}
                  in Kilo Credits
                </b>{' '}
                (the difference between {upgradeState.currentTier} and {upgradeState.newTier} for
                the current period).
              </p>
              <p>
                Going forward: <b>${TIER_CREDIT_USD[upgradeState.newTier]}/month</b> at the next
                renewal.
              </p>
              {(() => {
                const matchedRow = enrolledRows.find(
                  r => r.contributorId === upgradeState.contributorId
                );
                if (!matchedRow?.linkedUserId) {
                  return (
                    <p className="text-yellow-500">
                      ⚠️ No linked Kilo account found. The top-up credit cannot be granted until the
                      contributor has a Kilo account with a matching email.
                    </p>
                  );
                }
                return null;
              })()}
            </div>
          ) : null}

          <DialogFooter>
            <DialogClose asChild>
              <Button variant="secondary" disabled={upgradeMutation.isPending}>
                Cancel
              </Button>
            </DialogClose>
            <Button
              disabled={
                !canManageContributorCredits || upgradeMutation.isPending || upgradeState === null
              }
              onClick={() => {
                if (!upgradeState) return;
                upgradeMutation.mutate({
                  contributorId: upgradeState.contributorId,
                  newTier: upgradeState.newTier,
                });
              }}
            >
              {upgradeMutation.isPending ? 'Upgrading...' : 'Confirm upgrade'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Manual Enrollment Dialog */}
      <Dialog
        open={manualEnrollOpen}
        onOpenChange={open => {
          if (!open) {
            setManualEnrollOpen(false);
            setManualEmail('');
            setManualGithub('');
            setManualTier('contributor');
            setSelectedKiloUser(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-[520px]">
          <DialogHeader>
            <DialogTitle>Manual Enrollment</DialogTitle>
            <DialogDescription>
              Add a contributor directly to the enrolled list. Type an email to search for an
              existing Kilo account.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label className="text-sm font-medium">Email</label>
              <Input
                placeholder="contributor@example.com"
                value={manualEmail}
                onChange={e => {
                  setManualEmail(e.target.value);
                  if (selectedKiloUser && e.target.value !== selectedKiloUser.email) {
                    setSelectedKiloUser(null);
                  }
                }}
              />
              {trimmedManualEmail.length >= 2 && !selectedKiloUser ? (
                <div className="max-h-[160px] overflow-y-auto rounded-md border">
                  {userSearchResults.isLoading || isManualEmailDebouncing ? (
                    <div className="flex items-center justify-center py-4">
                      <Loader2 className="h-4 w-4 animate-spin" />
                    </div>
                  ) : (userSearchResults.data ?? []).length === 0 ? (
                    <div className="text-muted-foreground px-3 py-2 text-sm">
                      No matching Kilo accounts
                    </div>
                  ) : (
                    (userSearchResults.data ?? []).map(user => (
                      <button
                        key={user.userId}
                        type="button"
                        className="hover:bg-muted flex w-full items-center gap-2 px-3 py-2 text-left text-sm"
                        onClick={() => {
                          setSelectedKiloUser(user);
                          setManualEmail(user.email);
                        }}
                      >
                        <span className="font-medium">{user.email}</span>
                        {user.name ? (
                          <span className="text-muted-foreground">({user.name})</span>
                        ) : null}
                      </button>
                    ))
                  )}
                </div>
              ) : null}
              {selectedKiloUser ? (
                <div className="flex items-center gap-2 text-sm text-green-500">
                  <Check className="h-4 w-4" />
                  Linked to Kilo account: {selectedKiloUser.email}
                  {selectedKiloUser.name ? ` (${selectedKiloUser.name})` : ''}
                </div>
              ) : null}
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-sm font-medium">GitHub username (optional)</label>
              <Input
                placeholder="octocat"
                value={manualGithub}
                onChange={e => setManualGithub(e.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-sm font-medium">Tier</label>
              <Select
                value={manualTier}
                onValueChange={value => {
                  const parsed = parseContributorTier(value);
                  if (parsed) setManualTier(parsed);
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CONTRIBUTOR_TIER_VALUES.map(tier => (
                    <SelectItem key={tier} value={tier}>
                      {tier}
                      {TIER_CREDIT_USD[tier] > 0
                        ? ` — $${TIER_CREDIT_USD[tier]}/mo credits`
                        : ' — no credits'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {!selectedKiloUser && manualTier !== 'contributor' ? (
              <div className="bg-muted rounded-md px-3 py-2 text-sm">
                <AlertCircle className="mr-1 inline h-4 w-4" />
                No Kilo user selected — credits cannot be granted until linked.
              </div>
            ) : null}
          </div>

          <DialogFooter>
            <DialogClose asChild>
              <Button variant="secondary" disabled={manualEnrollMutation.isPending}>
                Cancel
              </Button>
            </DialogClose>
            <Button
              disabled={
                !canManageContributorCredits ||
                manualEnrollMutation.isPending ||
                !manualEmail ||
                !/^[^@]+@[^@]+\.[^@]+$/.test(manualEmail)
              }
              onClick={() => {
                manualEnrollMutation.mutate({
                  email: manualEmail,
                  githubLogin: manualGithub || null,
                  tier: manualTier,
                  kiloUserId: selectedKiloUser?.userId ?? null,
                });
              }}
            >
              {manualEnrollMutation.isPending ? 'Enrolling...' : 'Enroll contributor'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AdminPage>
  );
}
