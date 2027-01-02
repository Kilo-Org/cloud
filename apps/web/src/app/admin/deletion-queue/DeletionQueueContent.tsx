'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { AlertCircle, KeyRound, Plus, RefreshCw, RotateCcw, Search, X } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';

import type { RootRouter } from '@/routers/root-router';
import { useTRPC } from '@/lib/trpc/utils';
import { useRetireSecretDrafts } from '@/components/auth/useRetireSecretDrafts';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { DeletionQueueDetailContent } from './[id]/DeletionQueueDetailContent';
import { HistoricalUserIdsForm } from './HistoricalUserIdsForm';
import { USER_DELETION_BULK_RETRY_MAX } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { cn } from '@/lib/utils';
import { deletionAttentionHint } from '@/lib/user/deletion-queue/deletion-hints';
import {
  isActiveRequestStatus,
  isAttentionTaskStatus,
  isSuccessfulTaskStatus,
} from '@/lib/user/deletion-queue/deletion-types';
import {
  DELETION_QUEUE_TABS,
  formatAge,
  formatTimestamp,
  humanizeToken,
  parseDeletionEntries,
  parseDeletionQueueTab,
  shortId,
  statusBadgeClass,
  type DeletionQueueTab,
} from './deletion-queue-format';

const COLUMN_COUNT = 7;
const SHOW_CLOUD_INTAKE = true;

type RouterOutputs = inferRouterOutputs<RootRouter>;
type QueueSummary = RouterOutputs['admin']['userDeletionQueue']['summary'];
type ListRow = RouterOutputs['admin']['userDeletionQueue']['list']['rows'][number];
type PreviewResult = RouterOutputs['admin']['userDeletionQueue']['preview'];

export function DeletionQueueContent() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const tab = parseDeletionQueueTab(searchParams.get('tab'));
  const [searchEmail, setSearchEmail] = useState(() => {
    const initialEmail = searchParams.get('email')?.trim() || undefined;
    return initialEmail;
  });
  const [searchDraft, setSearchDraft] = useState(() => searchEmail ?? '');
  const lastScrubbedQueryStringRef = useRef<string | null>(null);

  useEffect(() => {
    if (!searchParams.has('email')) {
      lastScrubbedQueryStringRef.current = null;
      return;
    }
    const queryString = searchParams.toString();
    if (lastScrubbedQueryStringRef.current === queryString) return;
    lastScrubbedQueryStringRef.current = queryString;
    const nextEmail = searchParams.get('email')?.trim() || undefined;
    setSearchEmail(nextEmail);
    setSearchDraft(nextEmail ?? '');
    const params = new URLSearchParams(queryString);
    params.delete('email');
    const query = params.toString();
    router.replace(`${pathname}${query ? `?${query}` : ''}`, { scroll: false });
  }, [pathname, router, searchParams]);
  const [addOpen, setAddOpen] = useState(false);
  const [bulkRetryOpen, setBulkRetryOpen] = useState(false);
  const [credentialOpen, setCredentialOpen] = useState(false);
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);

  const summaryQuery = useQuery({
    ...trpc.admin.userDeletionQueue.summary.queryOptions(),
    refetchInterval: 15_000,
  });
  const listQuery = useQuery({
    ...trpc.admin.userDeletionQueue.list.queryOptions({
      tab,
      searchEmail,
      limit: 25,
    }),
    placeholderData: keepPreviousData,
    refetchInterval: query => {
      const queued = summaryQuery.data?.queued ?? 0;
      const hasActive = (query.state.data?.rows ?? []).some(row =>
        isActiveRequestStatus(row.status)
      );
      return queued > 0 || hasActive ? 5_000 : 15_000;
    },
  });

  const setTab = useCallback(
    (nextTab: DeletionQueueTab) => {
      const currentParams = new URLSearchParams(searchParams.toString());
      currentParams.delete('email');
      const params = new URLSearchParams(currentParams);
      if (nextTab === 'open') params.delete('tab');
      else params.set('tab', nextTab);
      const query = params.toString();
      if (query === currentParams.toString()) return;
      router.replace(`${pathname}${query ? `?${query}` : ''}`, { scroll: false });
    },
    [pathname, router, searchParams]
  );

  const applySearchEmail = useCallback(() => {
    const nextEmail = searchDraft.trim() || undefined;
    if (nextEmail === searchEmail) return;
    setSearchEmail(nextEmail);
    setSearchDraft(nextEmail ?? '');
  }, [searchDraft, searchEmail]);

  const rows = listQuery.data?.rows ?? [];
  const asOf = listQuery.data?.asOf;

  return (
    <div className="flex w-full flex-col gap-6">
      <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-start">
        <h2 className="text-2xl font-bold">Deletion queue</h2>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void summaryQuery.refetch();
              void listQuery.refetch();
            }}
            disabled={listQuery.isFetching}
          >
            <RefreshCw className={listQuery.isFetching ? 'animate-spin' : undefined} /> Refresh
          </Button>
          {(summaryQuery.data?.needsAttention ?? 0) > 0 ? (
            <Button variant="outline" size="sm" onClick={() => setBulkRetryOpen(true)}>
              <RotateCcw /> Bulk retry
            </Button>
          ) : null}
          {SHOW_CLOUD_INTAKE ? (
            <>
              <Button variant="secondary" size="sm" onClick={() => setCredentialOpen(true)}>
                <KeyRound /> Substack credential
              </Button>
              <Button size="sm" onClick={() => setAddOpen(true)}>
                <Plus /> Add requests
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {summaryQuery.isError ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>Queue summary could not load</AlertTitle>
          <AlertDescription>Refresh to try again.</AlertDescription>
        </Alert>
      ) : (
        <QueueSummaryStrip
          summary={summaryQuery.data}
          isLoading={summaryQuery.isLoading}
          onSelectTab={setTab}
        />
      )}

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Tabs value={tab} onValueChange={value => setTab(parseDeletionQueueTab(value))}>
          <TabsList className="h-auto flex-wrap">
            {DELETION_QUEUE_TABS.map(item => (
              <TabsTrigger key={item.value} value={item.value}>
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <form
          className="flex items-center gap-1"
          onSubmit={event => {
            event.preventDefault();
            applySearchEmail();
          }}
        >
          <Label htmlFor="deletion-queue-search" className="sr-only">
            Filter by email
          </Label>
          <div className="relative">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
            <Input
              id="deletion-queue-search"
              value={searchDraft}
              onChange={event => setSearchDraft(event.target.value)}
              onBlur={applySearchEmail}
              placeholder="Filter email"
              className="h-8 w-44 pl-7 font-mono text-xs"
              maxLength={320}
              title="Completed and cancelled requests stay redacted."
            />
          </div>
          {searchEmail || searchDraft ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 px-2"
              onClick={() => {
                setSearchDraft('');
                setSearchEmail(undefined);
              }}
            >
              <X />
              <span className="sr-only">Clear email filter</span>
            </Button>
          ) : null}
        </form>
      </div>

      {listQuery.isError ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>Deletion queue could not load</AlertTitle>
          <AlertDescription>{listQuery.error.message}</AlertDescription>
        </Alert>
      ) : (
        <DeletionQueueTable
          rows={rows}
          asOf={asOf}
          isLoading={listQuery.isLoading}
          selectedRequestId={selectedRequestId}
          onSelect={setSelectedRequestId}
        />
      )}

      <Sheet
        open={selectedRequestId !== null}
        onOpenChange={open => {
          if (!open) setSelectedRequestId(null);
        }}
      >
        <SheetContent
          side="right"
          className="w-full gap-0 overflow-hidden p-0 sm:max-w-2xl"
          onInteractOutside={event => {
            if (document.querySelectorAll('[role="dialog"]').length > 1) {
              event.preventDefault();
            }
          }}
        >
          <SheetHeader className="border-border shrink-0 border-b px-6 py-4 pr-12">
            <SheetTitle>Deletion request</SheetTitle>
            <SheetDescription className="font-mono">{selectedRequestId ?? '—'}</SheetDescription>
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-6 py-4">
            {selectedRequestId ? (
              <DeletionQueueDetailContent requestId={selectedRequestId} compact />
            ) : null}
          </div>
        </SheetContent>
      </Sheet>

      <AddRequestsDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        onSubmitted={() => {
          void queryClient.invalidateQueries(trpc.admin.userDeletionQueue.list.queryFilter());
          void queryClient.invalidateQueries(trpc.admin.userDeletionQueue.summary.queryFilter());
        }}
      />
      <BulkRetryDialog
        open={bulkRetryOpen}
        onOpenChange={setBulkRetryOpen}
        onRetried={() => {
          void queryClient.invalidateQueries(trpc.admin.userDeletionQueue.list.queryFilter());
          void queryClient.invalidateQueries(trpc.admin.userDeletionQueue.summary.queryFilter());
          void queryClient.invalidateQueries(
            trpc.admin.userDeletionQueue.attentionGroups.queryFilter()
          );
        }}
      />
      <SubstackCredentialDialog open={credentialOpen} onOpenChange={setCredentialOpen} />
    </div>
  );
}

function QueueSummaryStrip({
  summary,
  isLoading,
  onSelectTab,
}: {
  summary: QueueSummary | undefined;
  isLoading: boolean;
  onSelectTab: (tab: DeletionQueueTab) => void;
}) {
  if (isLoading && !summary) {
    return <Skeleton className="h-24 w-full rounded-lg" />;
  }
  if (!summary) return null;
  const items = [
    { tab: 'open' as const, label: 'Queued', value: summary.queued },
    {
      tab: 'needs_attention' as const,
      label: 'Needs attention',
      value: summary.needsAttention,
      attention: true,
    },
    {
      tab: 'completed' as const,
      label: `Completed (${summary.completedWindowDays}d)`,
      value: summary.completedLast7Days,
    },
  ];
  return (
    <section aria-label="Queue summary">
      <div className="grid grid-cols-1 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-3">
        {items.map(item => (
          <button
            key={item.tab}
            type="button"
            className="bg-card hover:bg-accent flex flex-col gap-0.5 p-3 text-left"
            onClick={() => onSelectTab(item.tab)}
          >
            <span className="text-muted-foreground text-xs font-medium">{item.label}</span>
            <span
              className={cn(
                'text-xl font-semibold tabular-nums',
                item.attention && item.value > 0 ? 'text-destructive' : 'text-foreground'
              )}
            >
              {item.value}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

function DeletionQueueTable({
  rows,
  asOf,
  isLoading,
  selectedRequestId,
  onSelect,
}: {
  rows: ListRow[];
  asOf: string | undefined;
  isLoading: boolean;
  selectedRequestId: string | null;
  onSelect: (requestId: string) => void;
}) {
  return (
    <div className="overflow-x-auto rounded-lg border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Created</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Target</TableHead>
            <TableHead>Ticket</TableHead>
            <TableHead>Progress</TableHead>
            <TableHead>Attention</TableHead>
            <TableHead>Last progress</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {isLoading && rows.length === 0
            ? Array.from({ length: 5 }, (_, rowIndex) => (
                <TableRow key={rowIndex}>
                  {Array.from({ length: COLUMN_COUNT }, (_, cellIndex) => (
                    <TableCell key={cellIndex}>
                      <Skeleton className="h-4 w-full max-w-24" />
                    </TableCell>
                  ))}
                </TableRow>
              ))
            : null}
          {!isLoading && rows.length === 0 ? (
            <TableRow>
              <TableCell colSpan={COLUMN_COUNT} className="h-24 text-center">
                <p className="text-sm font-medium">No requests in this view</p>
                <p className="text-muted-foreground text-sm">Add requests or choose another tab.</p>
              </TableCell>
            </TableRow>
          ) : null}
          {rows.map(row => {
            const done = row.tasks.filter(task => isSuccessfulTaskStatus(task.status)).length;
            const attention = row.tasks.find(task => isAttentionTaskStatus(task.status));
            return (
              <TableRow
                key={row.id}
                data-state={row.id === selectedRequestId ? 'selected' : undefined}
                className={cn(
                  'cursor-pointer',
                  row.stale ? 'bg-status-warning-surface/40' : undefined
                )}
                onClick={() => onSelect(row.id)}
              >
                <TableCell className="text-sm">
                  <div className="flex flex-col gap-0.5">
                    <span>{formatTimestamp(row.createdAt)}</span>
                    <span className="text-muted-foreground font-mono text-xs">
                      {shortId(row.id)}
                    </span>
                  </div>
                </TableCell>
                <TableCell>
                  <div className="flex flex-col gap-1">
                    <Badge variant="outline" className={statusBadgeClass(row.status)}>
                      {humanizeToken(row.status)}
                    </Badge>
                    {row.stale ? (
                      <Badge
                        variant="outline"
                        className="border-status-warning-border bg-status-warning-surface text-status-warning"
                      >
                        No progress 7d
                      </Badge>
                    ) : null}
                  </div>
                </TableCell>
                <TableCell className="text-sm">
                  {row.email ? (
                    <span className="block max-w-64 truncate font-mono" title={row.email}>
                      {row.email}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">Redacted</span>
                  )}
                </TableCell>
                <TableCell className="font-mono text-xs">{row.pylonTicket ?? '—'}</TableCell>
                <TableCell className="text-sm tabular-nums">
                  {done}/{row.tasks.length}
                </TableCell>
                <TableCell className="text-xs">
                  {row.preflightAttentionCode ? (
                    <span className="font-mono">{row.preflightAttentionCode}</span>
                  ) : attention ? (
                    <span className="font-mono">
                      {humanizeToken(attention.stepKey)}
                      {attention.lastErrorCode ? ` · ${attention.lastErrorCode}` : ''}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="text-sm">
                  <div className="flex flex-col gap-0.5">
                    <span>{formatTimestamp(row.lastProgressAt)}</span>
                    {asOf ? (
                      <span className="text-muted-foreground text-xs">
                        {formatAge(row.lastProgressAt, asOf)}
                      </span>
                    ) : null}
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

function AddRequestsDialog({
  open,
  onOpenChange,
  onSubmitted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmitted: () => void;
}) {
  const trpc = useTRPC();
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [mode, setMode] = useState('standard');
  const [historicalSubmitting, setHistoricalSubmitting] = useState(false);
  const previewVersion = useRef(0);
  const submitVersion = useRef(0);
  const entries = useMemo(() => parseDeletionEntries(text), [text]);
  const previewMutation = useMutation(trpc.admin.userDeletionQueue.preview.mutationOptions());
  const previewMutateAsync = previewMutation.mutateAsync;
  const submitMutation = useMutation(trpc.admin.userDeletionQueue.submit.mutationOptions());
  const canSubmit = (preview?.accepted.length ?? 0) > 0 && !submitMutation.isPending;
  const submitting = submitMutation.isPending || historicalSubmitting;

  useEffect(() => {
    if (!open || mode !== 'standard') return;
    if (entries.length === 0) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    const version = previewVersion.current;
    const handle = window.setTimeout(() => {
      void previewMutateAsync({ entries })
        .then(result => {
          if (!cancelled && version === previewVersion.current) setPreview(result);
        })
        .catch(error => {
          if (!cancelled && version === previewVersion.current) {
            toast.error(error instanceof Error ? error.message : 'Preview failed');
          }
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [entries, mode, open, previewMutateAsync]);

  const reset = () => {
    previewVersion.current += 1;
    submitVersion.current += 1;
    setText('');
    setPreview(null);
  };

  useRetireSecretDrafts(() => {
    reset();
    setMode('standard');
    setHistoricalSubmitting(false);
    previewMutation.reset();
    submitMutation.reset();
    onOpenChange(false);
  });

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (submitting) return;
        if (!next) {
          reset();
          setMode('standard');
        }
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-h-[85dvh] max-w-xl overflow-y-auto p-4 sm:p-6"
        showCloseButton={!submitting}
      >
        <DialogHeader>
          <DialogTitle>Add deletion requests</DialogTitle>
          <DialogDescription>
            {mode === 'historical'
              ? 'Clean up previously deleted accounts by user ID, without contacting the customer.'
              : 'One request per line. Email and ticket can be on the same line.'}
          </DialogDescription>
        </DialogHeader>
        <Tabs
          value={mode}
          onValueChange={value => {
            reset();
            setMode(value);
          }}
        >
          <TabsList className="w-full" aria-label="Request type">
            <TabsTrigger className="flex-1" value="standard" disabled={submitting}>
              Email / ticket
            </TabsTrigger>
            <TabsTrigger className="flex-1" value="historical" disabled={submitting}>
              Historical user IDs
            </TabsTrigger>
          </TabsList>
          <TabsContent value="historical">
            <HistoricalUserIdsForm
              onSubmitted={onSubmitted}
              onSubmittingChange={setHistoricalSubmitting}
            />
          </TabsContent>
          <TabsContent value="standard" className="space-y-4">
            <div className="flex flex-col gap-3">
              <Label htmlFor="deletion-entries">Targets</Label>
              <Textarea
                id="deletion-entries"
                value={text}
                onChange={event => {
                  previewVersion.current += 1;
                  setText(event.target.value);
                  setPreview(null);
                }}
                className="min-h-40 font-mono"
                placeholder={
                  'customer@example.com 1234\ncustomer2@example.com\nhttps://app.usepylon.com/issues/5678\n#9999'
                }
              />
              {preview ? (
                <div className="flex flex-col gap-2 text-sm">
                  {preview.accepted.length > 0 ? (
                    <div>
                      <p className="font-medium">Accepted ({preview.accepted.length})</p>
                      <ul className="space-y-1 text-xs">
                        {preview.accepted.map(entry => (
                          <li
                            key={`${entry.email}:${entry.pylonTicket ?? ''}`}
                            className="font-mono"
                          >
                            {entry.email || entry.pylonTicket}
                            {entry.pylonTicket ? ` · ${entry.pylonTicket}` : ''}
                            {entry.warnings.length > 0 ? (
                              <span className="text-status-warning block font-sans">
                                {entry.warnings
                                  .map(
                                    code =>
                                      deletionAttentionHint(code)?.title ?? humanizeToken(code)
                                  )
                                  .join(' · ')}
                              </span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {preview.rejected.length > 0 ? (
                    <div>
                      <p className="font-medium">Rejected ({preview.rejected.length})</p>
                      <ul className="space-y-1 text-xs">
                        {preview.rejected.map(entry => (
                          <li key={`${entry.email}:${entry.code}`} className="font-mono">
                            {entry.email} ·{' '}
                            <span className="text-status-warning">{entry.code}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
            <DialogFooter>
              <Button
                variant={preview ? 'secondary' : 'default'}
                onClick={async () => {
                  if (entries.length === 0) return;
                  const version = previewVersion.current;
                  try {
                    const result = await previewMutation.mutateAsync({ entries });
                    if (version === previewVersion.current) setPreview(result);
                  } catch (error) {
                    if (version === previewVersion.current) {
                      toast.error(error instanceof Error ? error.message : 'Preview failed');
                    }
                  }
                }}
                disabled={entries.length === 0 || previewMutation.isPending || submitting}
              >
                Preview
              </Button>
              <Button
                disabled={!canSubmit || previewMutation.isPending}
                onClick={async () => {
                  if (!preview || preview.accepted.length === 0) return;
                  const version = submitVersion.current;
                  const previewAtSubmit = previewVersion.current;
                  try {
                    const results = await submitMutation.mutateAsync({
                      entries: preview.accepted.map(entry => ({
                        email: entry.email,
                        pylonTicket: entry.pylonTicket ?? undefined,
                        ...(entry.email.trim() ? { trustedUserId: entry.userId } : {}),
                      })),
                    });
                    if (version !== submitVersion.current) return;
                    const failures = results.flatMap(result =>
                      result.status === 'invalid' || result.status === 'refused' ? [result] : []
                    );
                    if (failures.length > 0) {
                      if (
                        results.some(
                          result =>
                            result.status === 'enqueued' || result.status === 'already_active'
                        )
                      ) {
                        onSubmitted();
                      }
                      if (previewAtSubmit === previewVersion.current) {
                        previewVersion.current += 1;
                        setPreview(null);
                      }
                      const codes = [...new Set(failures.map(failure => failure.code))].join(', ');
                      toast.error(`Some requests could not be submitted: ${codes}`);
                      return;
                    }
                    toast.success('Requests submitted');
                    onSubmitted();
                    reset();
                    onOpenChange(false);
                  } catch (error) {
                    if (version !== submitVersion.current) return;
                    toast.error(error instanceof Error ? error.message : 'Submit failed');
                  }
                }}
              >
                Confirm submit
              </Button>
            </DialogFooter>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

function SubstackCredentialDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [material, setMaterial] = useState('');
  const [totpSecret, setTotpSecret] = useState('');
  const testVersionRef = useRef(0);
  const formVersionRef = useRef(0);
  const retireVersionRef = useRef(0);
  const wasOpenRef = useRef(open);
  const metaQuery = useQuery({
    ...trpc.admin.userDeletionQueue.substackCredential.queryOptions(),
    enabled: open,
    gcTime: 0,
  });
  const storeMutation = useMutation(
    trpc.admin.userDeletionQueue.replaceSubstackCredential.mutationOptions({ gcTime: 0 })
  );
  const testMutation = useMutation(
    trpc.admin.userDeletionQueue.testSubstackCredential.mutationOptions({ gcTime: 0 })
  );
  const deleteMutation = useMutation(
    trpc.admin.userDeletionQueue.deleteSubstackCredential.mutationOptions({ gcTime: 0 })
  );
  const meta = metaQuery.data;
  const metaError = metaQuery.isError;
  const testResult = testMutation.data?.result;
  const busy = storeMutation.isPending || testMutation.isPending || deleteMutation.isPending;
  const totpWithoutCookie = Boolean(totpSecret.trim()) && !material.trim();
  const sessionRefreshedAt =
    meta?.savedAt && meta.updatedAt && Date.parse(meta.updatedAt) > Date.parse(meta.savedAt)
      ? meta.updatedAt
      : null;

  const invalidate = () =>
    queryClient.invalidateQueries(trpc.admin.userDeletionQueue.substackCredential.queryFilter());

  const invalidateTest = () => {
    testVersionRef.current += 1;
    testMutation.reset();
  };

  const resetForm = () => {
    formVersionRef.current += 1;
    invalidateTest();
    storeMutation.reset();
    deleteMutation.reset();
    setMaterial('');
    setTotpSecret('');
  };
  useRetireSecretDrafts(() => {
    retireVersionRef.current += 1;
    resetForm();
    const credentialFilter = trpc.admin.userDeletionQueue.substackCredential.queryFilter();
    void queryClient.cancelQueries(credentialFilter);
    queryClient.removeQueries(credentialFilter);
    const mutationCache = queryClient.getMutationCache();
    for (const mutationKey of [
      trpc.admin.userDeletionQueue.replaceSubstackCredential.mutationKey(),
      trpc.admin.userDeletionQueue.testSubstackCredential.mutationKey(),
      trpc.admin.userDeletionQueue.deleteSubstackCredential.mutationKey(),
    ]) {
      for (const mutation of mutationCache.findAll({ mutationKey })) {
        mutationCache.remove(mutation);
      }
    }
    onOpenChange(false);
  });

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      return;
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    const credentialFilter = trpc.admin.userDeletionQueue.substackCredential.queryFilter();
    void queryClient.cancelQueries(credentialFilter);
    queryClient.removeQueries(credentialFilter);
  }, [open, queryClient, trpc]);

  const onMaterialChange = (value: string) => {
    invalidateTest();
    setMaterial(value);
  };

  const onTotpChange = (value: string) => {
    invalidateTest();
    setTotpSecret(value);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!next) resetForm();
        onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Substack credential</DialogTitle>
          <DialogDescription>
            Encrypted service-account session cookie used by the Substack task. Test before storing.
            Values are not logged.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {metaError ? (
            <p role="alert" className="text-status-warning text-sm">
              Could not load stored credential metadata. Reload before changing the stored
              credential.
            </p>
          ) : (
            <p className="text-sm">
              {meta?.configured
                ? [
                    meta.savedAt
                      ? `Last updated by ${meta.savedByEmail ?? meta.savedByName ?? 'a user'} on ${formatTimestamp(meta.savedAt)}`
                      : meta.savedByEmail || meta.savedByName
                        ? `Last updated by ${meta.savedByEmail ?? meta.savedByName} · time not recorded`
                        : 'Last user update time not recorded',
                    meta.totpConfigured ? 'TOTP configured' : 'cookie only',
                  ].join(' · ')
                : 'No credential stored'}
            </p>
          )}
          {sessionRefreshedAt ? (
            <p className="text-muted-foreground text-xs">
              Session cookie refreshed automatically {formatTimestamp(sessionRefreshedAt)}
            </p>
          ) : null}
          {testResult ? (
            <p className="text-sm">
              {testResult.status === 'healthy'
                ? `Healthy${testResult.name || testResult.handle ? ` · ${testResult.name ?? testResult.handle}` : ''}${
                    testResult.totpVerified
                      ? ' · TOTP reauth verified (does not prove delete permission)'
                      : ''
                  }`
                : testResult.status === 'expired'
                  ? 'Session expired. Paste a fresh cookie.'
                  : testResult.status === 'missing'
                    ? 'Nothing stored to test.'
                    : `Test failed · ${testResult.errorCode}`}
            </p>
          ) : null}
          <div className="flex flex-col gap-2">
            <Label htmlFor="substack-material">Session material</Label>
            <Textarea
              id="substack-material"
              value={material}
              onChange={event => onMaterialChange(event.target.value)}
              disabled={busy}
              className="min-h-28 font-mono"
              placeholder="connect.sid=…"
            />
            <p className="text-muted-foreground text-xs">
              Paste the full <span className="font-mono">connect.sid=…</span> cookie string from the
              service account session.
            </p>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="substack-totp">TOTP secret</Label>
            <Input
              id="substack-totp"
              type="password"
              autoComplete="new-password"
              value={totpSecret}
              onChange={event => onTotpChange(event.target.value)}
              disabled={busy}
              className="font-mono"
              placeholder="Base32 secret"
            />
            <p className="text-muted-foreground text-xs">
              The service account&apos;s base32 authenticator secret, not a 6-digit code. Leave
              blank to store cookie-only; a full replace with a blank TOTP secret clears any stored
              secret.
            </p>
            {totpWithoutCookie ? (
              <p className="text-status-warning text-xs">
                Paste a session cookie to test a TOTP secret; testing stored uses its own secret.
              </p>
            ) : null}
          </div>
        </div>
        <DialogFooter className="flex-wrap">
          <Button
            variant="secondary"
            disabled={busy || totpWithoutCookie || (!material.trim() && !meta?.configured)}
            onClick={async () => {
              const version = testVersionRef.current;
              const retireVersion = retireVersionRef.current;
              const cookie = material.trim();
              const isStale = () =>
                version !== testVersionRef.current || retireVersion !== retireVersionRef.current;
              try {
                const outcome = await testMutation.mutateAsync(
                  cookie ? { material: cookie, totpSecret: totpSecret.trim() } : {}
                );
                if (isStale()) return;
                if (!cookie) await invalidate();
                if (isStale()) return;
                if (outcome.refreshedCookie) setMaterial(outcome.refreshedCookie);
                if (outcome.result.status === 'healthy') {
                  toast.success(
                    outcome.result.totpVerified
                      ? 'Substack session and TOTP reauthentication are healthy'
                      : 'Substack session is healthy'
                  );
                } else if (outcome.result.status === 'expired') {
                  toast.error('Substack session expired');
                } else if (outcome.result.status !== 'missing') {
                  toast.error(`Substack test failed · ${outcome.result.errorCode}`);
                }
              } catch (error) {
                if (isStale()) return;
                toast.error(error instanceof Error ? error.message : 'Test failed');
              }
            }}
          >
            Test
          </Button>
          {meta?.configured ? (
            <Button
              variant="outline"
              disabled={busy}
              onClick={async () => {
                const version = formVersionRef.current;
                const retireVersion = retireVersionRef.current;
                const isStale = () =>
                  version !== formVersionRef.current || retireVersion !== retireVersionRef.current;
                try {
                  await deleteMutation.mutateAsync();
                  if (isStale()) return;
                  toast.success('Substack credential removed');
                  resetForm();
                  await invalidate();
                } catch (error) {
                  if (isStale()) return;
                  toast.error(error instanceof Error ? error.message : 'Disconnect failed');
                }
              }}
            >
              Disconnect
            </Button>
          ) : null}
          <Button
            disabled={!material.trim() || busy || metaError}
            onClick={async () => {
              const version = formVersionRef.current;
              const retireVersion = retireVersionRef.current;
              const isStale = () =>
                version !== formVersionRef.current || retireVersion !== retireVersionRef.current;
              try {
                await storeMutation.mutateAsync({
                  material: material.trim(),
                  totpSecret: totpSecret.trim(),
                });
                if (isStale()) return;
                toast.success('Substack credential stored');
                resetForm();
                await invalidate();
              } catch (error) {
                if (isStale()) return;
                toast.error(error instanceof Error ? error.message : 'Could not store credential');
              }
            }}
          >
            Store credential
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BulkRetryDialog({
  open,
  onOpenChange,
  onRetried,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRetried: () => void;
}) {
  const trpc = useTRPC();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const groupsQuery = useQuery({
    ...trpc.admin.userDeletionQueue.attentionGroups.queryOptions(),
    enabled: open,
  });
  const bulkRetryMutation = useMutation(
    trpc.admin.userDeletionQueue.bulkRetryTasks.mutationOptions()
  );

  const groups = groupsQuery.isError ? [] : (groupsQuery.data ?? []);
  const activeKey =
    selectedKey && groups.some(group => `${group.stepKey}:${group.errorCode}` === selectedKey)
      ? selectedKey
      : groups.length === 1
        ? `${groups[0].stepKey}:${groups[0].errorCode}`
        : null;
  const selectedGroup =
    groups.find(group => `${group.stepKey}:${group.errorCode}` === activeKey) ?? null;

  const resetForm = () => {
    setSelectedKey(null);
    setReason('');
    bulkRetryMutation.reset();
  };
  useRetireSecretDrafts(() => {
    resetForm();
    onOpenChange(false);
  });

  const batchSize = selectedGroup ? Math.min(selectedGroup.count, USER_DELETION_BULK_RETRY_MAX) : 0;

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!next) resetForm();
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Bulk retry attention tasks</DialogTitle>
          <DialogDescription>
            Re-queue active tasks matching one step and error code. Retries up to{' '}
            {USER_DELETION_BULK_RETRY_MAX} tasks per action and records an audit entry.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          {groupsQuery.isLoading ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-12 w-full rounded-md" />
              <Skeleton className="h-12 w-full rounded-md" />
            </div>
          ) : groupsQuery.isError ? (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertTitle>Could not load attention groups</AlertTitle>
              <AlertDescription className="flex items-center justify-between gap-2">
                <span>{groupsQuery.error.message}</span>
                <Button variant="outline" size="sm" onClick={() => void groupsQuery.refetch()}>
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          ) : groups.length === 0 ? (
            <p className="text-muted-foreground rounded-md border p-4 text-center text-sm">
              No active tasks currently need attention with an error code.
            </p>
          ) : (
            <div className="flex max-h-60 flex-col gap-2 overflow-y-auto">
              {groups.map(group => {
                const key = `${group.stepKey}:${group.errorCode}`;
                const selected = key === activeKey;
                const hint = deletionAttentionHint(group.errorCode);
                return (
                  <button
                    key={key}
                    type="button"
                    disabled={bulkRetryMutation.isPending}
                    onClick={() => setSelectedKey(key)}
                    className={cn(
                      'flex items-start justify-between gap-3 rounded-md border p-3 text-left transition-colors',
                      selected ? 'border-primary bg-accent' : 'hover:bg-accent/50'
                    )}
                  >
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-sm font-medium">
                        {humanizeToken(group.stepKey)} ·{' '}
                        <span className="font-mono text-xs">{group.errorCode}</span>
                      </span>
                      {hint ? (
                        <span className="text-muted-foreground text-xs">{hint.title}</span>
                      ) : null}
                    </div>
                    <Badge variant="secondary" className="shrink-0 tabular-nums">
                      {group.count}
                    </Badge>
                  </button>
                );
              })}
            </div>
          )}

          {groups.length > 0 ? (
            <div className="flex flex-col gap-2">
              <Label htmlFor="bulk-retry-reason">Reason</Label>
              <Textarea
                id="bulk-retry-reason"
                value={reason}
                onChange={event => setReason(event.target.value)}
                disabled={bulkRetryMutation.isPending}
                placeholder="Why these tasks are safe to retry now"
                maxLength={500}
              />
            </div>
          ) : null}

          {bulkRetryMutation.isError ? (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertTitle>Bulk retry failed</AlertTitle>
              <AlertDescription>{bulkRetryMutation.error.message}</AlertDescription>
            </Alert>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            disabled={bulkRetryMutation.isPending}
            onClick={() => {
              resetForm();
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button
            disabled={!selectedGroup || !reason.trim() || bulkRetryMutation.isPending}
            onClick={async () => {
              if (!selectedGroup) return;
              try {
                const result = await bulkRetryMutation.mutateAsync({
                  stepKey: selectedGroup.stepKey,
                  errorCode: selectedGroup.errorCode,
                  reason: reason.trim(),
                  limit: USER_DELETION_BULK_RETRY_MAX,
                });
                onRetried();
                if (result.retriedCount === 0) {
                  toast.info('No matching tasks were eligible for retry');
                } else if (result.remainingCount > 0) {
                  toast.success(
                    `Retried ${result.retriedCount} ${humanizeToken(selectedGroup.stepKey)} tasks (${result.remainingCount} remaining)`
                  );
                } else {
                  toast.success(
                    `Retried ${result.retriedCount} ${humanizeToken(selectedGroup.stepKey)} tasks`
                  );
                }
                if (result.remainingCount === 0) {
                  resetForm();
                  onOpenChange(false);
                } else {
                  void groupsQuery.refetch();
                }
              } catch (error) {
                toast.error(error instanceof Error ? error.message : 'Bulk retry failed');
              }
            }}
          >
            {selectedGroup
              ? selectedGroup.count > USER_DELETION_BULK_RETRY_MAX
                ? `Retry ${batchSize} of ${selectedGroup.count} tasks`
                : `Retry ${batchSize} ${batchSize === 1 ? 'task' : 'tasks'}`
              : 'Retry tasks'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
