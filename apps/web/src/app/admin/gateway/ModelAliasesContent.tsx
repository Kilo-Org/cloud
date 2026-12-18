'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Clock3, RefreshCw, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useTRPC } from '@/lib/trpc/utils';
import { cn } from '@/lib/utils';

const switchTime = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});

export function ModelAliasesContent() {
  const trpc = useTRPC();
  const { data, isPending, isFetching, isError, refetch } = useQuery(
    trpc.admin.gatewayConfig.getLatestAliasTargets.queryOptions()
  );
  const [search, setSearch] = useState('');
  const [pendingOnly, setPendingOnly] = useState(false);
  const query = search.trim().toLowerCase();
  const aliases = data ?? [];
  const pendingCount = aliases.filter(item => item.pending).length;
  const rows = aliases
    .filter(
      ({ alias, target, pending }) =>
        (!pendingOnly || pending) &&
        [alias, target, pending?.target].some(id => id?.toLowerCase().includes(query))
    )
    .sort(
      (a, b) =>
        (a.pending && b.pending
          ? Date.parse(a.pending.effective_at) - Date.parse(b.pending.effective_at)
          : Number(!!b.pending) - Number(!!a.pending)) || a.alias.localeCompare(b.alias)
    );

  return (
    <Card>
      <CardHeader className="gap-2 pb-5">
        <div className="flex items-center justify-between gap-2">
          <CardTitle>Model aliases</CardTitle>
          <Button variant="outline" size="sm" disabled={isFetching} onClick={() => void refetch()}>
            <RefreshCw
              aria-hidden
              className={isFetching ? 'motion-safe:animate-spin' : undefined}
            />
            Refresh
          </Button>
        </div>
        <CardDescription>
          See which model each OpenRouter alias points to and which changes are pending. After 24
          hours, pending changes take effect on the next successful provider sync.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {isError && (
          <p role="alert" className="text-destructive text-sm">
            Couldn’t load the latest mappings. Try refreshing.
          </p>
        )}
        {isPending && (
          <p role="status" className="text-muted-foreground text-sm">
            Loading aliases…
          </p>
        )}
        {data && (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative w-full sm:max-w-sm">
                <Search
                  className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
                  aria-hidden
                />
                <Input
                  type="search"
                  aria-label="Search aliases and targets"
                  placeholder="Search model IDs"
                  className="pl-9"
                  value={search}
                  onChange={event => setSearch(event.target.value)}
                />
              </div>
              <Button
                variant={pendingOnly ? 'secondary' : 'outline'}
                aria-pressed={pendingOnly}
                onClick={() => setPendingOnly(!pendingOnly)}
              >
                <Clock3 aria-hidden /> Pending only ({pendingCount})
              </Button>
              <span role="status" className="text-muted-foreground ml-auto text-sm tabular-nums">
                {rows.length} of {aliases.length} aliases
              </span>
            </div>
            {rows.length === 0 ? (
              <p className="text-muted-foreground py-6 text-center text-sm">
                {!aliases.length
                  ? 'No stored aliases.'
                  : pendingOnly && !pendingCount
                    ? 'No pending updates.'
                    : 'No matching aliases.'}
              </p>
            ) : (
              <Table className="table-fixed max-lg:block">
                <TableHeader className="max-lg:sr-only">
                  <TableRow>
                    <TableHead>Alias</TableHead>
                    <TableHead>Current target</TableHead>
                    <TableHead>Pending target</TableHead>
                    <TableHead className="w-48">Eligible from (UTC)</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="max-lg:block">
                  {rows.map(({ alias, target, pending }) => (
                    <TableRow
                      key={alias}
                      className="max-lg:grid max-lg:h-auto max-lg:gap-2 max-lg:py-4"
                    >
                      <TableCell className="font-mono text-sm wrap-anywhere max-lg:p-0 max-lg:font-semibold">
                        {alias}
                      </TableCell>
                      <TableCell className="font-mono text-sm wrap-anywhere max-lg:p-0">
                        <span className="text-muted-foreground mr-2 font-sans lg:hidden">
                          Current
                        </span>
                        {target}
                      </TableCell>
                      <TableCell
                        className={cn(
                          'font-mono text-sm wrap-anywhere max-lg:p-0',
                          !pending && 'max-lg:hidden'
                        )}
                      >
                        {pending ? (
                          <>
                            <span className="text-muted-foreground mr-2 font-sans lg:hidden">
                              Pending
                            </span>
                            {pending.target}
                          </>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell
                        className={cn(
                          'text-muted-foreground text-sm tabular-nums max-lg:p-0',
                          !pending && 'max-lg:hidden'
                        )}
                      >
                        {pending ? (
                          <time
                            dateTime={pending.effective_at}
                            className="inline-flex items-center gap-2"
                          >
                            <Clock3 className="size-3.5 shrink-0" aria-hidden />
                            <span>
                              <span className="lg:hidden">Eligible from </span>
                              {switchTime.format(new Date(pending.effective_at))}
                              <span className="lg:hidden"> UTC</span>
                            </span>
                          </time>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
