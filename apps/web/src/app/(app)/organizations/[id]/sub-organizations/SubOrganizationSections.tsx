'use client';

import type { inferRouterOutputs } from '@trpc/server';
import { AlertTriangle, ExternalLink, Search, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import type { FormEvent } from 'react';

import { CreateSubOrganizationButton } from '@/components/organizations/OrganizationChildOrganizationsCard';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatMicrodollars } from '@/lib/admin-utils';
import { formatLargeNumber } from '@/lib/utils';
import {
  parseSubOrganizationPeopleSearchParams,
  SUB_ORGANIZATION_PEOPLE_ASSIGNMENT_OPTIONS,
  SUB_ORGANIZATION_PEOPLE_FILTER_KEYS,
  SUB_ORGANIZATION_PEOPLE_ROLE_OPTIONS,
  SUB_ORGANIZATION_PEOPLE_SORT_OPTIONS,
  SUB_ORGANIZATION_PEOPLE_STATUS_OPTIONS,
  subOrganizationPeopleFilterLabel,
  type SubOrganizationPeopleFilterKey,
} from '@/lib/organizations/sub-organizations/people-filters';
import { seatCountReadout } from '@kilocode/app-shared/organizations';
import type { RootRouter } from '@/routers/root-router';
import type { Granularity, PeriodOption } from '@/components/usage-analytics/types';

type Outputs = inferRouterOutputs<RootRouter>;
type Overview = Outputs['organizations']['subOrganizations']['overview'];
type People = Outputs['organizations']['subOrganizations']['people'];
type Credits = Outputs['organizations']['subOrganizations']['credits'];
type ModelPolicy = Outputs['organizations']['subOrganizations']['modelPolicy'];
type Permissions = Outputs['organizations']['subOrganizations']['permissions'];
type Usage = Outputs['organizations']['subOrganizations']['usage'];

export type UsageDataStatus = 'loading' | 'available' | 'unavailable';

/** A seats cell's value: the shared readout, linted against a zero total. */
function formatSeatCell(input: { seatsEnforced: boolean; used: number; total: number }): string {
  return seatCountReadout({ ...input, formatNumber: value => value.toLocaleString() });
}

function OrganizationLink({ id, name }: { id: string; name: string }) {
  return (
    <Link
      className="text-blue-400 underline-offset-4 hover:underline focus-visible:underline focus-visible:outline-none"
      href={`/organizations/${encodeURIComponent(id)}`}
    >
      {name}
    </Link>
  );
}

export function SectionState({
  isLoading,
  error,
  children,
}: {
  isLoading: boolean;
  error: { message: string } | null;
  children: React.ReactNode;
}) {
  if (error) {
    return (
      <Alert variant="destructive">
        <AlertTriangle className="size-4" />
        <AlertDescription>
          We couldn't load this section. Refresh the page and try again.
        </AlertDescription>
      </Alert>
    );
  }
  if (isLoading) {
    return (
      <Card>
        <CardHeader>
          <Skeleton className="h-5 w-56" />
          <Skeleton className="h-4 w-80 max-w-full" />
        </CardHeader>
        <CardContent className="space-y-3">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </CardContent>
      </Card>
    );
  }
  return children;
}

export function OverviewSection({
  organizationId,
  data,
  spendByOrganization,
  usageDataStatus,
}: {
  organizationId: string;
  data: Overview;
  spendByOrganization: Map<string, number>;
  usageDataStatus: UsageDataStatus;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <CardTitle>Organization overview</CardTitle>
          <CardDescription>
            Compare membership, seats, available credits, and 30-day spend across direct
            sub-organizations.
          </CardDescription>
        </div>
        {data.canCreateSubOrganizations && (
          <CreateSubOrganizationButton organizationId={organizationId} />
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        {usageDataStatus === 'unavailable' && (
          <Alert variant="warning">
            <AlertTriangle className="size-4" />
            <AlertDescription>
              30-day usage data is temporarily unavailable. Organization details remain current, but
              spend cannot be shown right now.
            </AlertDescription>
          </Alert>
        )}
        {data.children.length === 0 ? (
          <p className="text-muted-foreground py-6 text-center text-sm">
            No sub-organizations yet. Create one to start managing it separately.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Sub-organization</TableHead>
                  <TableHead>Plan</TableHead>
                  <TableHead className="text-right">Members</TableHead>
                  <TableHead className="text-right">Seats</TableHead>
                  <TableHead className="text-right">Credit balance</TableHead>
                  <TableHead className="text-right">Spend (30 days)</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.children.map(child => (
                  <TableRow key={child.id}>
                    <TableCell className="font-medium">
                      <OrganizationLink id={child.id} name={child.name} />
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline" className="capitalize">
                        {child.plan}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{child.memberCount}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {child.requireSeats
                        ? formatSeatCell({
                            seatsEnforced: true,
                            used: child.seatCount.used,
                            total: child.seatCount.total,
                          })
                        : 'Not required'}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatMicrodollars(child.balanceMicrodollars)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {usageDataStatus === 'loading' ? (
                        <Skeleton className="ml-auto h-4 w-16" />
                      ) : usageDataStatus === 'unavailable' ? (
                        <span className="text-muted-foreground">Unavailable</span>
                      ) : (
                        formatMicrodollars(spendByOrganization.get(child.id) ?? 0)
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function PeopleSection({ data }: { data: People }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const filters = parseSubOrganizationPeopleSearchParams(searchParams);
  const activeFilters: Record<SubOrganizationPeopleFilterKey, string | undefined> = {
    search: filters.search,
    subOrganization: filters.subOrganizationId,
    role: filters.role,
    status: filters.status,
    assignment: filters.assignment,
  };
  const hasFilters = SUB_ORGANIZATION_PEOPLE_FILTER_KEYS.some(key => Boolean(activeFilters[key]));

  function updateQuery(updates: Record<string, string | null>, preservePage = false) {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(updates)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    if (!preservePage) next.delete('page');
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    updateQuery({ search: String(formData.get('search') ?? '').trim() || null });
  }

  const sortValue = `${filters.sortBy}:${filters.sortDirection}`;
  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>People by sub-organization</CardTitle>
          <CardDescription>
            Users with administrative permissions in the parent organization retain those
            permissions in its sub-organizations, regardless of whether they have a direct
            membership.
          </CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Sub-organization</TableHead>
                <TableHead className="text-right">Members</TableHead>
                <TableHead className="text-right">Pending invites</TableHead>
                <TableHead className="text-right">Seats</TableHead>
                <TableHead>Direct owners</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.children.map(child => (
                <TableRow key={child.id}>
                  <TableCell className="font-medium">{child.name}</TableCell>
                  <TableCell className="text-right tabular-nums">{child.memberCount}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {child.pendingInvitationCount}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatSeatCell({
                      seatsEnforced: child.requireSeats,
                      used: child.seatCount.used,
                      total: child.seatCount.total,
                    })}
                  </TableCell>
                  <TableCell className="max-w-64 truncate">
                    {child.owners.map(owner => owner.name).join(', ') || 'No direct owner'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>People</CardTitle>
          <CardDescription>
            Parent members, sub-organization members, and pending invitations appear once per
            identity.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-col gap-3">
            <form className="flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={submitSearch}>
              <div className="min-w-0 flex-1 space-y-1.5">
                <Label htmlFor="people-search">Name or email</Label>
                <Input
                  key={filters.search ?? ''}
                  id="people-search"
                  name="search"
                  type="search"
                  defaultValue={filters.search ?? ''}
                  placeholder="Search people"
                />
              </div>
              <Button type="submit">
                <Search /> Search
              </Button>
            </form>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
              <div className="space-y-1.5">
                <Label htmlFor="people-organization">Sub-organization</Label>
                <Select
                  value={filters.subOrganizationId ?? 'all'}
                  onValueChange={value =>
                    updateQuery({ subOrganization: value === 'all' ? null : value })
                  }
                >
                  <SelectTrigger id="people-organization" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All sub-organizations</SelectItem>
                    {data.children.map(child => (
                      <SelectItem key={child.id} value={child.id}>
                        {child.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="people-role">Role</Label>
                <Select
                  value={filters.role ?? 'all'}
                  onValueChange={value => updateQuery({ role: value === 'all' ? null : value })}
                >
                  <SelectTrigger id="people-role" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All roles</SelectItem>
                    {SUB_ORGANIZATION_PEOPLE_ROLE_OPTIONS.map(option => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="people-status">Status</Label>
                <Select
                  value={filters.status ?? 'all'}
                  onValueChange={value => updateQuery({ status: value === 'all' ? null : value })}
                >
                  <SelectTrigger id="people-status" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All statuses</SelectItem>
                    {SUB_ORGANIZATION_PEOPLE_STATUS_OPTIONS.map(option => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="people-assignment">Assignment</Label>
                <Select
                  value={filters.assignment ?? 'all'}
                  onValueChange={value =>
                    updateQuery({ assignment: value === 'all' ? null : value })
                  }
                >
                  <SelectTrigger id="people-assignment" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All people</SelectItem>
                    {SUB_ORGANIZATION_PEOPLE_ASSIGNMENT_OPTIONS.map(option => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="people-sort">Sort</Label>
                <Select
                  value={sortValue}
                  onValueChange={value => {
                    const [sort, direction] = value.split(':');
                    updateQuery({ sort, direction });
                  }}
                >
                  <SelectTrigger id="people-sort" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SUB_ORGANIZATION_PEOPLE_SORT_OPTIONS.map(option => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            {hasFilters && (
              <div className="flex flex-wrap items-center gap-2" aria-label="Active filters">
                {SUB_ORGANIZATION_PEOPLE_FILTER_KEYS.flatMap(key => {
                  const value = activeFilters[key];
                  return value
                    ? [
                        <Button
                          key={key}
                          variant="outline"
                          size="sm"
                          onClick={() => updateQuery({ [key]: null })}
                        >
                          {key === 'subOrganization'
                            ? (data.children.find(child => child.id === value)?.name ?? value)
                            : subOrganizationPeopleFilterLabel(key, value)}
                          <X />
                        </Button>,
                      ]
                    : [];
                })}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    updateQuery(
                      Object.fromEntries(
                        SUB_ORGANIZATION_PEOPLE_FILTER_KEYS.map(key => [key, null])
                      )
                    )
                  }
                >
                  Clear filters
                </Button>
              </div>
            )}
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Person</TableHead>
                  <TableHead>Email</TableHead>
                  <TableHead>Parent role</TableHead>
                  <TableHead>Sub-organization memberships</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.people.map(person => (
                  <TableRow key={person.identityKey}>
                    <TableCell className="font-medium">{person.name}</TableCell>
                    <TableCell className="text-muted-foreground">{person.email}</TableCell>
                    <TableCell className="capitalize">
                      {person.parentMembership?.role.replace('_', ' ') ?? 'Not a parent member'}
                    </TableCell>
                    <TableCell className="min-w-72">
                      <div className="flex flex-wrap gap-2">
                        {person.memberships.map(membership => (
                          <Badge key={membership.organizationId} variant="secondary">
                            {membership.organizationName}: {membership.role.replace('_', ' ')}
                          </Badge>
                        ))}
                        {person.memberships.length === 0 && (
                          <span className="text-muted-foreground">No sub-organization</span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-2">
                        {person.statuses.map(status => (
                          <Badge
                            key={status}
                            variant={status === 'pending' ? 'outline' : 'secondary'}
                          >
                            {status === 'pending' ? 'Pending invitation' : 'Accepted'}
                          </Badge>
                        ))}
                        {person.invitations.map(invitation => (
                          <span
                            key={`${invitation.organizationId}-${invitation.role}`}
                            className="text-muted-foreground text-xs"
                          >
                            {invitation.organizationName}: {invitation.role.replace('_', ' ')}
                          </span>
                        ))}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
                {data.people.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className="text-muted-foreground py-10 text-center">
                      No people match the current filters.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-muted-foreground text-sm tabular-nums">
              {data.pageInfo.total} {data.pageInfo.total === 1 ? 'person' : 'people'}
            </p>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={data.pageInfo.page <= 1}
                onClick={() => updateQuery({ page: String(data.pageInfo.page - 1) }, true)}
              >
                Previous
              </Button>
              <span className="text-muted-foreground flex items-center px-2 text-sm tabular-nums">
                Page {data.pageInfo.page} of {Math.max(1, data.pageInfo.pageCount)}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={data.pageInfo.page >= data.pageInfo.pageCount}
                onClick={() => updateQuery({ page: String(data.pageInfo.page + 1) }, true)}
              >
                Next
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function usageDetailsHref(
  parentId: string,
  childId: string,
  period: PeriodOption,
  granularity: Granularity
) {
  const params = new URLSearchParams({ scope: childId, period, granularity });
  return `/organizations/${encodeURIComponent(parentId)}/usage-details?${params.toString()}`;
}

export function UsageSection({
  organizationId,
  data,
  period,
  granularity,
}: {
  organizationId: string;
  data: Usage;
  period: PeriodOption;
  granularity: Granularity;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Usage by sub-organization</CardTitle>
        <CardDescription>
          Billable usage for the selected period, excluding personal usage.
        </CardDescription>
      </CardHeader>
      <CardContent className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Sub-organization</TableHead>
              <TableHead className="text-right">Spend</TableHead>
              <TableHead className="text-right">Requests</TableHead>
              <TableHead className="text-right">Tokens</TableHead>
              <TableHead className="text-right">Analytics</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.children.map(child => {
              return (
                <TableRow key={child.id}>
                  <TableCell className="font-medium">{child.name}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatMicrodollars(child.costMicrodollars)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatLargeNumber(child.requests)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatLargeNumber(child.tokens)}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button asChild variant="ghost" size="sm">
                      <Link href={usageDetailsHref(organizationId, child.id, period, granularity)}>
                        View <ExternalLink />
                      </Link>
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

export function CreditsSection({
  organizationId,
  data,
  thirtyDaySpend,
  usageDataStatus,
}: {
  organizationId: string;
  data: Credits;
  thirtyDaySpend: Map<string, number>;
  usageDataStatus: UsageDataStatus;
}) {
  return (
    <div className="space-y-4">
      {data.kiloPassStatus === 'unavailable' && (
        <Alert variant="notice">
          <AlertTriangle className="size-4" />
          <AlertDescription>
            Kilo Pass allocation data is temporarily unavailable. Credit balances and usage remain
            current.
          </AlertDescription>
        </Alert>
      )}
      {usageDataStatus === 'unavailable' && (
        <Alert variant="warning">
          <AlertTriangle className="size-4" />
          <AlertDescription>
            30-day usage data is temporarily unavailable. Credit balances remain current, but burn
            and runway cannot be calculated right now.
          </AlertDescription>
        </Alert>
      )}
      <Card>
        <CardHeader className="flex-row items-start justify-between gap-4">
          <div className="space-y-1.5">
            <CardTitle>Credits and runway</CardTitle>
            <CardDescription>
              Balances are shown after processing due credit expirations.
            </CardDescription>
          </div>
          <Button asChild variant="outline" size="sm">
            <Link
              href={`/organizations/${encodeURIComponent(organizationId)}/sub-organizations/distribute-funds`}
            >
              Distribute funds
            </Link>
          </Button>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Sub-organization</TableHead>
                <TableHead className="text-right">Balance</TableHead>
                <TableHead className="text-right">Acquired</TableHead>
                <TableHead className="text-right">Used</TableHead>
                <TableHead>Next expiry</TableHead>
                <TableHead>Auto top-up</TableHead>
                <TableHead className="text-right">Kilo Pass</TableHead>
                <TableHead className="text-right">30-day burn</TableHead>
                <TableHead className="text-right">Runway</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.children.map(child => {
                const spend = thirtyDaySpend.get(child.id) ?? 0;
                const dailyBurn = spend / 30;
                const runway =
                  dailyBurn > 0 ? Math.max(0, child.balanceMicrodollars) / dailyBurn : null;
                const belowMinimum =
                  child.minimumBalanceMicrodollars !== null &&
                  child.balanceMicrodollars < child.minimumBalanceMicrodollars;
                return (
                  <TableRow key={child.id}>
                    <TableCell className="font-medium">
                      <div className="flex items-center gap-2">
                        {child.name}
                        {belowMinimum && <Badge variant="destructive">Below minimum</Badge>}
                      </div>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatMicrodollars(child.balanceMicrodollars)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatMicrodollars(child.totalMicrodollarsAcquired)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatMicrodollars(child.microdollarsUsed)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {child.nextCreditExpirationAt
                        ? new Date(child.nextCreditExpirationAt).toLocaleDateString()
                        : 'None'}
                    </TableCell>
                    <TableCell>{child.autoTopUpEnabled ? 'Enabled' : 'Disabled'}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {data.kiloPassStatus === 'unavailable'
                        ? 'Unavailable'
                        : child.kiloPassAllocation
                          ? child.kiloPassAllocation.nextPassCount === null ||
                            child.kiloPassAllocation.nextPassCount ===
                              child.kiloPassAllocation.currentPassCount
                            ? child.kiloPassAllocation.currentPassCount
                            : `${child.kiloPassAllocation.currentPassCount} to ${child.kiloPassAllocation.nextPassCount}`
                          : 'None'}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {usageDataStatus === 'loading' ? (
                        <Skeleton className="ml-auto h-4 w-16" />
                      ) : usageDataStatus === 'unavailable' ? (
                        <span className="text-muted-foreground">Unavailable</span>
                      ) : (
                        formatMicrodollars(spend)
                      )}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {usageDataStatus === 'loading' ? (
                        <Skeleton className="ml-auto h-4 w-20" />
                      ) : usageDataStatus === 'unavailable' ? (
                        <span className="text-muted-foreground">Unavailable</span>
                      ) : runway === null ? (
                        'No observed burn'
                      ) : (
                        `${Math.floor(runway)} days`
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

function restrictionList(values: string[] | null, unrestrictedLabel: string) {
  if (values === null) return unrestrictedLabel;
  if (values.length === 0) return 'None';
  return values.join(', ');
}

function modelCoverageLabel(count: number | undefined, catalog: ModelPolicy['catalog']) {
  if (catalog.status === 'unavailable' || count === undefined) return 'Catalog unavailable';
  const total = catalog.kiloRouteModelCount;
  if (total === 0) return 'No catalog models';
  return count === total
    ? `All ${total} catalog ${total === 1 ? 'model' : 'models'}`
    : `${count} of ${total} ${total === 1 ? 'model' : 'models'}`;
}

function AllowedModels({
  child,
  catalog,
}: {
  child: ModelPolicy['children'][number];
  catalog: ModelPolicy['catalog'];
}) {
  const { configured, effective, enforcement, pendingAutoEnableCount } =
    child.organizationRestrictions;
  const inactive = enforcement === 'inactive_plan';
  const stored = configured.modelAllowList;
  const current = effective.modelAllowList;
  const outsideCatalog = stored && current ? stored.count - current.count : 0;
  const models = stored ?? current;
  const remaining = models ? models.count - models.preview.length : 0;
  const source = stored
    ? stored.count === 0
      ? 'Empty allow list'
      : `${stored.count} configured`
    : inactive
      ? 'No allow list'
      : 'No allow list. Legacy deny list applies.';

  return (
    <div className="space-y-1 tabular-nums">
      <p>{inactive ? 'Not enforced' : modelCoverageLabel(current?.count, catalog)}</p>
      <div className="text-muted-foreground text-xs">
        {pendingAutoEnableCount ? <p>{pendingAutoEnableCount} pending auto-enable</p> : null}
        {models && models.count > 0 ? (
          <details>
            <summary className="cursor-pointer">
              {source}
              {outsideCatalog > 0 && ` · ${outsideCatalog} outside the catalog`}
            </summary>
            <div className="mt-2 space-y-1">
              <p>{stored ? 'Configured model IDs' : 'Allowed catalog models'}</p>
              <ul className="font-mono break-all">
                {models.preview.map(id => (
                  <li key={id}>{id}</li>
                ))}
              </ul>
              {remaining > 0 && <p>{remaining} more</p>}
              {remaining > 0 && !inactive && (
                <Link
                  className="text-foreground underline underline-offset-4"
                  href={`/organizations/${encodeURIComponent(child.id)}/providers-and-models`}
                >
                  View providers and models
                </Link>
              )}
            </div>
          </details>
        ) : (
          source
        )}
      </div>
    </div>
  );
}

export function ModelsSection({ data }: { data: ModelPolicy }) {
  return (
    <div className="flex flex-col gap-4">
      <Alert variant="notice">
        <AlertDescription>
          Parent and child model policies are independent. This comparison does not enforce parent
          settings as a ceiling over children.
        </AlertDescription>
      </Alert>
      <Card>
        <CardHeader>
          <CardTitle>Model policy</CardTitle>
          <CardDescription>
            {data.catalog.status === 'available'
              ? `Model counts cover Kilo routes before provider and group restrictions. Divergence uses the full catalog (${data.catalog.distinctModelCount} models).`
              : 'Catalog coverage and divergence are unavailable. You can still review configured policies.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Sub-organization</TableHead>
                <TableHead>Default model</TableHead>
                <TableHead>Providers</TableHead>
                <TableHead>Allowed models</TableHead>
                <TableHead>Default access</TableHead>
                <TableHead>Org Auto</TableHead>
                <TableHead>Groups</TableHead>
                <TableHead>Data collection</TableHead>
                <TableHead>Divergence</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.children.map(child => {
                const inactive = child.organizationRestrictions.enforcement === 'inactive_plan';
                const delta = child.divergence?.organizationCeiling;
                return (
                  <TableRow key={child.id}>
                    <TableCell className="font-medium">
                      <div className="flex flex-col items-start gap-1">
                        <OrganizationLink id={child.id} name={child.name} />
                        {inactive && <Badge variant="outline">Inactive on Teams</Badge>}
                      </div>
                    </TableCell>
                    <TableCell className="max-w-48 truncate">
                      {child.defaultModel ?? 'Not set'}
                    </TableCell>
                    <TableCell className="max-w-64 truncate">
                      {restrictionList(
                        child.organizationRestrictions.configured.providerAllowList,
                        'All providers'
                      )}
                    </TableCell>
                    <TableCell className="min-w-48 max-w-64">
                      <AllowedModels child={child} catalog={data.catalog} />
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      Configured: {child.defaultPolicy.configured?.mode ?? 'not configured'} /
                      Effective: {child.defaultPolicy.effectiveGrant.mode}
                    </TableCell>
                    <TableCell>
                      {child.orgAutoModel
                        ? `${child.orgAutoModel.routeCount} routes / fallback ${child.orgAutoModel.fallbackModel} / ${child.orgAutoModel.status.replaceAll('_', ' ')}`
                        : 'Not configured'}
                    </TableCell>
                    <TableCell className="max-w-72">
                      {child.groupPolicies.groups.length === 0
                        ? 'None'
                        : child.groupPolicies.groups
                            .map(group =>
                              group.modelAccessPolicy?.mode === 'selected'
                                ? `${group.groupName}: selected (${group.modelAccessPolicy.selectedModelCount} models, ${group.modelAccessPolicy.selectedProviderCount} providers)`
                                : `${group.groupName}: ${group.modelAccessPolicy?.mode ?? 'not configured'}`
                            )
                            .join(', ')}
                    </TableCell>
                    <TableCell className="capitalize">
                      {child.dataCollection ?? 'Default'}
                    </TableCell>
                    <TableCell className="min-w-64">
                      {delta ? (
                        <details>
                          <summary className="cursor-pointer text-sm">
                            {delta.models.parentOnly.length} parent-only /{' '}
                            {delta.models.childOnly.length} child-only models
                          </summary>
                          <div className="text-muted-foreground mt-2 space-y-1 text-xs">
                            <p>
                              Parent-only models: {delta.models.parentOnly.join(', ') || 'None'}
                            </p>
                            <p>Child-only models: {delta.models.childOnly.join(', ') || 'None'}</p>
                            <p>
                              Parent-only providers:{' '}
                              {delta.providers.parentOnly.join(', ') || 'None'}
                            </p>
                            <p>
                              Child-only providers: {delta.providers.childOnly.join(', ') || 'None'}
                            </p>
                          </div>
                        </details>
                      ) : (
                        'Unavailable'
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

function ssoSummary(policy: Permissions['children'][number]['effectiveSsoPolicy']) {
  if (policy.status === 'not_required') return 'Not required';
  if (policy.status === 'misconfigured')
    return `Misconfigured: ${policy.reason.replaceAll('_', ' ')}`;
  return `${policy.domains.join(', ')} (${policy.source.replace('_', ' ')})`;
}

export function PermissionsSection({ data }: { data: Permissions }) {
  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Inherited parent access</CardTitle>
          <CardDescription>
            These parent owners, admins, and billing managers inherit their parent role on every
            direct child without becoming child members.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          {data.inheritedAccess.users.map(user => (
            <Badge key={user.kiloUserId} variant="secondary">
              {user.name}: {user.parentRole.replace('_', ' ')}
              {user.isBot ? ' / bot' : ''}
            </Badge>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Permissions and policy</CardTitle>
          <CardDescription>
            Child ownership, SSO, feature settings, and configured spend limits.
          </CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Sub-organization</TableHead>
                <TableHead>Roles</TableHead>
                <TableHead>Configured SSO</TableHead>
                <TableHead>SSO policy</TableHead>
                <TableHead>Company domain</TableHead>
                <TableHead>Features</TableHead>
                <TableHead>Daily spend limits</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.children.map(child => (
                <TableRow key={child.id}>
                  <TableCell className="font-medium">
                    <div className="flex flex-col items-start gap-1">
                      <OrganizationLink id={child.id} name={child.name} />
                      {!child.hasIndependentOwner && (
                        <Badge variant="destructive">No independent owner</Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    {child.roleBreakdown.owner} owners / {child.roleBreakdown.billing_manager}{' '}
                    billing / {child.roleBreakdown.member} members
                  </TableCell>
                  <TableCell>
                    {child.ssoDomains.length > 0 ? child.ssoDomains.join(', ') : 'Not set'}
                  </TableCell>
                  <TableCell className="max-w-72">{ssoSummary(child.effectiveSsoPolicy)}</TableCell>
                  <TableCell>{child.companyDomain ?? 'Not set'}</TableCell>
                  <TableCell className="max-w-72">
                    Usage limits: {child.featureSettings.enableUsageLimits === true ? 'on' : 'off'}{' '}
                    / Projects: {child.featureSettings.projectsUiEnabled === true ? 'on' : 'off'} /
                    Data: {child.featureSettings.dataCollection ?? 'default'}
                  </TableCell>
                  <TableCell>
                    {child.dailyUserLimits.length === 0
                      ? 'None'
                      : child.dailyUserLimits
                          .map(limit => {
                            const active = limit.enforcedForRole && limit.enforcedForSeatMode;
                            const reason = !limit.enforcedForRole
                              ? 'billing role'
                              : !limit.enforcedForSeatMode
                                ? 'seat mode'
                                : null;
                            return `${limit.name}: ${formatMicrodollars(limit.limitMicrodollars)} (${active ? 'active' : `inactive: ${reason}`})`;
                          })
                          .join(', ')}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
