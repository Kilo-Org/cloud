'use client';

import { useMemo, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { keepPreviousData, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { isBlockableDomain } from '@/lib/abuse/blacklist-domain-input';
import { useDebouncedValue } from '@/components/organizations/guardrails/mcp-and-skills/use-debounced-value';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Search,
  Shield,
  Users,
} from 'lucide-react';

const PAGE_SIZE = 8;

function parseDomains(text: string) {
  return new Set(
    text
      .toLowerCase()
      .split(/[\s,|]+/)
      .filter(Boolean)
  );
}

type Draft = {
  version: string;
  additions: string;
  removals: string[];
  tlds?: string;
};

function EditTab() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const filter = useDebouncedValue(search.trim(), 250);
  const { data, isLoading, isPlaceholderData, isFetching, refetch } = useQuery({
    ...trpc.admin.blacklistDomains.get.queryOptions({ search: filter, offset, limit: PAGE_SIZE }),
    placeholderData: keepPreviousData,
    enabled: filter === search.trim(),
    // Revisiting a cached page could pin an edit to an older version of the list.
    gcTime: 0,
    staleTime: 0,
  });

  // A search or background refresh must never rebase unsaved edits onto a newer version.
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editingDomains, setEditingDomains] = useState(false);
  const additions = useMemo(() => parseDomains(draft?.additions ?? ''), [draft?.additions]);
  const invalid = useMemo(
    () => [...additions].find(domain => !isBlockableDomain(domain)),
    [additions]
  );

  const mutation = useMutation(
    trpc.admin.blacklistDomains.set.mutationOptions({
      onSuccess: async (result, input) => {
        setDraft(null);
        setOffset(0);
        void queryClient.invalidateQueries(trpc.admin.blacklistDomains.stats.queryFilter());
        void queryClient.invalidateQueries(trpc.admin.blacklistDomains.suspicious.queryFilter());
        void queryClient.invalidateQueries({
          queryKey: ['block-blacklisted-domains-counts'],
        });

        const { blocked, remaining, failed } = result.backfill;
        const accountLabel = `${blocked.toLocaleString()} existing ${
          blocked === 1 ? 'account' : 'accounts'
        }`;

        if (failed) {
          toast.warning(
            'Saved, but blocking existing accounts failed. Run the backfill to finish.'
          );
        } else if (remaining) {
          toast.warning(
            `Saved. Blocked ${accountLabel}; more remain. Run the backfill to finish the rest.`
          );
        } else if (blocked > 0) {
          toast.success(`Saved. Blocked ${accountLabel}.`);
        } else if (result.addedCount || result.removedCount) {
          toast.success(
            `Domains saved: ${result.addedCount.toLocaleString()} added, ${result.removedCount.toLocaleString()} removed.`
          );
        } else {
          toast.success(input.blocked_tlds ? 'Signup TLDs saved.' : 'No domain changes needed.');
        }
        await queryClient.invalidateQueries(trpc.admin.blacklistDomains.get.queryFilter());
      },
      onError: error => {
        if (error.data?.code === 'CONFLICT') void refetch();
        else toast.error(error.message || 'Failed to update');
      },
    })
  );

  if (isLoading) {
    return <div className="text-muted-foreground py-8 text-sm">Loading...</div>;
  }
  if (!data) {
    return (
      <div role="alert" className="flex items-center gap-3 py-8 text-sm">
        Failed to load blocked domains.
        <Button variant="outline" onClick={() => void refetch()}>
          Retry
        </Button>
      </div>
    );
  }

  const current: Draft = draft ?? { version: data.version, additions: '', removals: [] };
  const savedTlds = data.blocked_signup_tlds.join('\n');
  const tldsChanged = current.tlds !== undefined;
  const hasChanges = additions.size > 0 || current.removals.length > 0 || tldsChanged;
  const conflict =
    hasChanges && (current.version !== data.version || mutation.error?.data?.code === 'CONFLICT');
  const overlap = current.removals.find(domain => additions.has(domain));
  const showInvalid = invalid && (!editingDomains || additions.size > 1);
  const searching = isPlaceholderData || filter !== search.trim();
  const busy = mutation.isPending;

  function edit(changes: Partial<Omit<Draft, 'version'>>) {
    const next = { ...current, ...changes };
    if (next.tlds === savedTlds) next.tlds = undefined;
    if (!next.additions && !next.removals.length && next.tlds === undefined) {
      setDraft(null);
      mutation.reset();
    } else {
      setDraft(next);
    }
  }

  function save() {
    mutation.mutate({
      add: [...additions],
      remove: current.removals,
      expected_version: current.version,
      ...(current.tlds !== undefined
        ? {
            blocked_tlds: current.tlds
              .split(/[\n|]/)
              .map(tld => tld.trim())
              .filter(Boolean),
          }
        : {}),
    });
  }

  return (
    <Card className="@container">
      <CardContent className="grid gap-6 p-4 sm:p-6 @3xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-6">
          <div className="flex flex-col gap-2">
            <Label htmlFor="domains-to-block" className="text-base font-semibold">
              <Shield className="size-4" /> Block domains
            </Label>
            <p id="domain-impact" className="text-muted-foreground text-sm">
              Blocks signups and existing non-admin accounts on these email domains and their
              subdomains. Access changes can take up to a minute.
            </p>
            <Textarea
              id="domains-to-block"
              aria-describedby="domain-impact domain-format"
              aria-errormessage="domain-error"
              aria-invalid={!!showInvalid || !!overlap}
              placeholder={'example.com\nmail.example.org'}
              value={current.additions}
              onFocus={() => setEditingDomains(true)}
              onBlur={() => setEditingDomains(false)}
              onChange={e => edit({ additions: e.target.value })}
              disabled={busy}
              rows={6}
              spellCheck={false}
              autoCapitalize="none"
              className="font-mono text-sm"
            />
            <p id="domain-format" className="text-muted-foreground text-xs">
              Separate domains with new lines, spaces, commas or pipes (|). Duplicates are skipped.
            </p>
            {(showInvalid || overlap) && (
              <p
                id="domain-error"
                role="alert"
                className="text-status-destructive text-sm wrap-anywhere"
              >
                {invalid
                  ? `“${invalid.slice(0, 80)}” isn’t a full email domain. Use a domain like example.com.`
                  : `${overlap} is marked for both blocking and removal. Choose one.`}
              </p>
            )}
          </div>
          <div className="flex flex-col gap-2 border-t pt-5">
            <Label htmlFor="blocked-signup-tlds">Blocked signup TLDs</Label>
            <p id="tld-help" className="text-muted-foreground text-sm">
              Only blocks new signups. Enter one top-level domain per line, with or without a
              leading dot.
            </p>
            <Textarea
              id="blocked-signup-tlds"
              aria-describedby="tld-help"
              placeholder={'shop\ntop'}
              value={current.tlds ?? savedTlds}
              onChange={e => edit({ tlds: e.target.value })}
              disabled={busy}
              rows={3}
              spellCheck={false}
              autoCapitalize="none"
              className="font-mono text-sm"
            />
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-3">
          <Label htmlFor="blocked-domain-search" className="text-base font-semibold">
            Blocked domains <Badge variant="secondary">{data.totalCount.toLocaleString()}</Badge>
          </Label>
          <div className="relative">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
            <Input
              id="blocked-domain-search"
              type="search"
              maxLength={253}
              placeholder="Search blocked domains"
              className="pl-9"
              value={search}
              onChange={e => {
                setSearch(e.target.value);
                setOffset(0);
              }}
            />
          </div>
          <ul aria-busy={searching} className="divide-y rounded-md border aria-busy:opacity-50">
            {data.domains.length === 0 && (
              <li className="text-muted-foreground px-3 py-8 text-center text-sm">
                {data.totalCount === 0 ? 'No domains blocked yet.' : 'No matching domains.'}
              </li>
            )}
            {data.domains.map(domain => {
              const removing = current.removals.includes(domain);
              return (
                <li key={domain} className="flex items-center justify-between gap-2 py-1 pr-1 pl-3">
                  <code
                    className={
                      removing
                        ? 'text-muted-foreground text-sm break-all line-through'
                        : 'text-sm break-all'
                    }
                  >
                    {domain}
                  </code>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground pointer-coarse:h-11"
                    aria-label={removing ? `Undo removal of ${domain}` : `Remove ${domain}`}
                    disabled={busy || searching}
                    onClick={() =>
                      edit({
                        removals: removing
                          ? current.removals.filter(d => d !== domain)
                          : [...current.removals, domain],
                      })
                    }
                  >
                    {removing ? 'Undo' : 'Remove'}
                  </Button>
                </li>
              );
            })}
          </ul>
          <div className="flex items-center justify-between gap-2">
            <span role="status" className="text-muted-foreground text-xs tabular-nums">
              {searching
                ? 'Searching…'
                : data.domains.length > 0 &&
                  `${(offset + 1).toLocaleString()}–${(offset + data.domains.length).toLocaleString()} of ${data.matchCount.toLocaleString()}`}
            </span>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="Previous page"
                disabled={searching || offset === 0}
                onClick={() => setOffset(offset - PAGE_SIZE)}
              >
                <ChevronLeft />
              </Button>
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="Next page"
                disabled={searching || offset + PAGE_SIZE >= data.matchCount}
                onClick={() => setOffset(offset + PAGE_SIZE)}
              >
                <ChevronRight />
              </Button>
            </div>
          </div>
        </div>
      </CardContent>

      <div className="bg-card sticky bottom-0 flex flex-wrap items-center justify-between gap-3 rounded-b-xl border-t p-4 sm:px-6">
        <div className="text-muted-foreground min-w-0 text-sm wrap-anywhere">
          {conflict ? (
            <p role="alert">
              The list changed. Reload to keep pasted domains and reset removals and signup TLDs.
            </p>
          ) : hasChanges ? (
            <p role="status">
              {[
                additions.size > 0 && `${additions.size.toLocaleString()} to block`,
                current.removals.length > 0 &&
                  `${current.removals.length.toLocaleString()} to remove`,
                tldsChanged && 'Signup TLDs changed',
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          ) : data.updated_by_email ? (
            <p>
              Last updated by {data.updated_by_email}
              {data.updated_at && <> at {new Date(data.updated_at).toLocaleString()}</>}
            </p>
          ) : (
            'No pending changes'
          )}
        </div>
        <div className="flex gap-2">
          {conflict ? (
            <Button
              variant="outline"
              disabled={isFetching || searching}
              onClick={async () => {
                const latest = await refetch();
                if (!latest.isSuccess) {
                  toast.error('Failed to reload blocked domains. Try again.');
                  return;
                }
                setDraft(previous =>
                  previous?.additions
                    ? { version: latest.data.version, additions: previous.additions, removals: [] }
                    : null
                );
                mutation.reset();
              }}
            >
              Reload list
            </Button>
          ) : (
            hasChanges && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setDraft(null);
                  mutation.reset();
                }}
              >
                Discard
              </Button>
            )
          )}
          <Button
            onClick={save}
            disabled={busy || !hasChanges || conflict || !!invalid || !!overlap || searching}
          >
            {busy ? 'Saving…' : 'Save changes'}
          </Button>
        </div>
      </div>
    </Card>
  );
}

function StatsTab() {
  const trpc = useTRPC();

  const { data: stats, isLoading } = useQuery(trpc.admin.blacklistDomains.stats.queryOptions());

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle>Blocked Users by Domain</CardTitle>
            <CardDescription>
              Number of registered users matching each blacklisted domain
            </CardDescription>
          </div>
          {stats && (
            <div className="flex gap-4 text-sm">
              <Badge variant="secondary" className="px-3 py-1">
                {stats.totalDomains} {stats.totalDomains === 1 ? 'domain' : 'domains'}
              </Badge>
              <Badge variant="destructive" className="px-3 py-1">
                <Users className="mr-1 h-3 w-3" />
                {stats.totalBlockedUsers.toLocaleString()} blocked users
              </Badge>
            </div>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="text-muted-foreground py-8 text-center text-sm">Loading stats...</div>
        ) : !stats || stats.domains.length === 0 ? (
          <div className="text-muted-foreground py-8 text-center">
            No blacklisted domains configured
          </div>
        ) : (
          <>
            {stats.domains.length < stats.totalDomains && (
              <p className="text-muted-foreground mb-2 text-xs">
                Showing the {stats.domains.length} domains with the most matching users, of{' '}
                {stats.totalDomains.toLocaleString()} blacklisted domains.
              </p>
            )}
            <div className="rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Domain</TableHead>
                    <TableHead className="text-right">Blocked Users</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {stats.domains.map(domain => (
                    <TableRow key={domain.domain}>
                      <TableCell className="font-medium">
                        <code className="bg-muted rounded px-2 py-1 text-sm">{domain.domain}</code>
                      </TableCell>
                      <TableCell className="text-right">
                        {domain.blockedCount > 0 ? (
                          <Badge variant={domain.blockedCount > 100 ? 'destructive' : 'secondary'}>
                            {domain.blockedCount.toLocaleString()}
                          </Badge>
                        ) : (
                          <span className="text-muted-foreground">0</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function SuspiciousTab() {
  const trpc = useTRPC();
  const [hideLegitimateProviders, setHideLegitimateProviders] = useState(true);

  const { data, isLoading } = useQuery(
    trpc.admin.blacklistDomains.suspicious.queryOptions({ hideLegitimateProviders })
  );

  const domains = data?.domains ?? [];
  const blacklistedCount = domains.filter(d => d.isBlacklisted).length;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle>Suspicious Domains</CardTitle>
            <CardDescription>
              Top 100 registrable domains by blocked account count, then total account count. Only
              shows domains where at least 30% of accounts have been blocked when the provider-noise
              filter is on. Use this to spot domains that are accumulating abuse but aren&apos;t yet
              blacklisted.
            </CardDescription>
          </div>
          {data && (
            <div className="flex gap-4 text-sm">
              <Badge variant="secondary" className="px-3 py-1">
                {domains.length} {domains.length === 1 ? 'domain' : 'domains'}
              </Badge>
              <Badge variant="outline" className="px-3 py-1">
                <Shield className="mr-1 h-3 w-3" />
                {blacklistedCount} already blacklisted
              </Badge>
            </div>
          )}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex items-center gap-2">
          <Checkbox
            id="hide-legitimate-providers"
            checked={hideLegitimateProviders}
            onCheckedChange={checked => setHideLegitimateProviders(checked === true)}
          />
          <Label htmlFor="hide-legitimate-providers" className="text-sm font-normal">
            Hide legitimate high-volume providers
          </Label>
        </div>
        {isLoading ? (
          <div className="text-muted-foreground py-8 text-center text-sm">Loading…</div>
        ) : domains.length === 0 ? (
          <div className="text-muted-foreground py-8 text-center">No data</div>
        ) : (
          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Status</TableHead>
                  <TableHead>Domain</TableHead>
                  <TableHead className="text-right">Accounts</TableHead>
                  <TableHead className="text-right">Blocked</TableHead>
                  <TableHead className="text-right">% Blocked</TableHead>
                  <TableHead>First seen</TableHead>
                  <TableHead>Last seen</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {domains.map(domain => (
                  <TableRow
                    key={domain.domain}
                    className={domain.isBlacklisted ? 'bg-muted/60' : undefined}
                  >
                    <TableCell>
                      {domain.isBlacklisted ? (
                        <Badge variant="secondary" className="gap-1">
                          <CheckCircle2 className="h-3 w-3" />
                          Blacklisted
                        </Badge>
                      ) : (
                        <Badge variant="destructive" className="gap-1">
                          <AlertTriangle className="h-3 w-3" />
                          Not blacklisted
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell
                      className={domain.isBlacklisted ? 'text-muted-foreground' : 'font-medium'}
                    >
                      <code className="bg-muted rounded px-2 py-1 text-sm">{domain.domain}</code>
                    </TableCell>
                    <TableCell className="text-right">
                      {domain.accountCount.toLocaleString()}
                    </TableCell>
                    <TableCell className="text-right">
                      {domain.blockedAccountCount > 0 ? (
                        <Badge
                          variant={domain.blockedAccountCount > 100 ? 'destructive' : 'secondary'}
                        >
                          {domain.blockedAccountCount.toLocaleString()}
                        </Badge>
                      ) : (
                        <span className="text-muted-foreground">0</span>
                      )}
                    </TableCell>
                    <TableCell className="text-muted-foreground text-right text-xs">
                      {domain.blockedAccountPercent.toFixed(2)}%
                    </TableCell>
                    <TableCell className="text-muted-foreground text-xs">
                      {formatTimestamp(domain.firstSeen)}
                    </TableCell>
                    <TableCell className="text-muted-foreground text-xs">
                      {formatTimestamp(domain.lastSeen)}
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

function formatTimestamp(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleDateString();
}

const tabTriggerClass =
  'text-muted-foreground hover:text-foreground data-[state=active]:border-foreground data-[state=active]:text-foreground rounded-none border-b-2 border-transparent px-0 py-3 text-sm font-medium transition-colors data-[state=active]:border-0 data-[state=active]:border-b-2 data-[state=active]:bg-transparent data-[state=active]:shadow-none';

const blacklistedDomainsTabs = ['edit', 'stats', 'suspicious'] as const;
type BlacklistedDomainsTab = (typeof blacklistedDomainsTabs)[number];

function isBlacklistedDomainsTab(value: string): value is BlacklistedDomainsTab {
  return blacklistedDomainsTabs.some(tab => tab === value);
}

function getTabFromSearchParam(value: string | null): BlacklistedDomainsTab {
  if (value && isBlacklistedDomainsTab(value)) {
    return value;
  }

  return 'edit';
}

export function BlacklistedDomains() {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const activeTab = getTabFromSearchParam(searchParams.get('tab'));

  function handleTabChange(tab: string) {
    const nextTab = getTabFromSearchParam(tab);
    const params = new URLSearchParams(searchParams);
    params.set('tab', nextTab);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  }

  return (
    <Tabs value={activeTab} onValueChange={handleTabChange}>
      <TabsList className="h-auto w-full justify-start gap-6 rounded-none border-b bg-transparent p-0">
        <TabsTrigger value="edit" className={tabTriggerClass}>
          Edit
        </TabsTrigger>
        <TabsTrigger value="stats" className={tabTriggerClass}>
          Stats
        </TabsTrigger>
        <TabsTrigger value="suspicious" className={tabTriggerClass}>
          Suspicious
        </TabsTrigger>
      </TabsList>
      <TabsContent value="edit" className="mt-4">
        <EditTab />
      </TabsContent>
      <TabsContent value="stats" className="mt-4">
        {activeTab === 'stats' && <StatsTab />}
      </TabsContent>
      <TabsContent value="suspicious" className="mt-4">
        {activeTab === 'suspicious' && <SuspiciousTab />}
      </TabsContent>
      {/* Release gremlin appeased: the domains remain blacklisted from stand-up comedy. */}
    </Tabs>
  );
}
