'use client';

import { adminFetch } from '@/lib/admin/admin-fetch';

import { useEffect, useMemo, useRef, useState } from 'react';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import Link from 'next/link';
import { toast } from 'sonner';
import type { BulkBlockResponse } from '@/lib/abuse/bulkBlock';
import type { UnconfirmedDeviceClosures } from '@/lib/auth/device-session-realtime';
import { BULK_BLOCK_MAX_IDENTIFIERS } from '@/lib/abuse/bulk-block-limit';

const DEFAULT_BULK_BLOCK_ERROR = 'Unexpected response from bulk-block endpoint';

type BulkBlockFailure = Extract<BulkBlockResponse, { success: false }>;

function normalizeClosureCount(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

function normalizeUnconfirmedClosures(value: unknown): UnconfirmedDeviceClosures {
  const record =
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  return {
    'session-ingest': normalizeClosureCount(record['session-ingest']),
    'event-service': normalizeClosureCount(record['event-service']),
  };
}

function normalizeBatchFailure(value: unknown): BulkBlockFailure['batchFailure'] {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.code !== 'batch_outcome_unknown' ||
    typeof record.committedCount !== 'number' ||
    typeof record.batchSize !== 'number'
  ) {
    return undefined;
  }
  return {
    code: 'batch_outcome_unknown',
    committedCount: record.committedCount,
    batchSize: record.batchSize,
    unconfirmedClosures: normalizeUnconfirmedClosures(record.unconfirmedClosures),
  };
}

function normalizeBulkBlockResponse(value: unknown): BulkBlockResponse {
  if (typeof value !== 'object' || value === null) {
    return { success: false, error: DEFAULT_BULK_BLOCK_ERROR, foundIds: [] };
  }
  const record = value as Record<string, unknown>;
  if (record.success === true) {
    return {
      success: true,
      updatedCount: typeof record.updatedCount === 'number' ? record.updatedCount : 0,
      alreadyBlockedCount:
        typeof record.alreadyBlockedCount === 'number' ? record.alreadyBlockedCount : 0,
      skippedCount: typeof record.skippedCount === 'number' ? record.skippedCount : 0,
      unconfirmedClosures: normalizeUnconfirmedClosures(record.unconfirmedClosures),
    };
  }
  const failure: BulkBlockFailure = {
    success: false,
    error:
      typeof record.error === 'string' && record.error.trim().length > 0
        ? record.error
        : DEFAULT_BULK_BLOCK_ERROR,
    foundIds: Array.isArray(record.foundIds)
      ? record.foundIds.filter((id): id is string => typeof id === 'string')
      : [],
  };
  if (record.forbiddenSuperadmin === true) failure.forbiddenSuperadmin = true;
  const batchFailure = normalizeBatchFailure(record.batchFailure);
  if (batchFailure) failure.batchFailure = batchFailure;
  return failure;
}

async function parseBulkBlockResponse(res: Response): Promise<BulkBlockResponse> {
  let text: string;
  try {
    text = await res.text();
  } catch {
    return {
      success: false,
      error: `${DEFAULT_BULK_BLOCK_ERROR} (HTTP ${res.status})`,
      foundIds: [],
    };
  }
  try {
    return normalizeBulkBlockResponse(JSON.parse(text) as unknown);
  } catch {
    return {
      success: false,
      error: `${DEFAULT_BULK_BLOCK_ERROR} (HTTP ${res.status})`,
      foundIds: [],
    };
  }
}

function BulkBlockTab() {
  const [rawIds, setRawIds] = useState('');
  const [reason, setReason] = useState('');
  const [result, setResult] = useState<BulkBlockResponse | null>(null);
  const [submittedReason, setSubmittedReason] = useState('');
  const [signedOut, setSignedOut] = useState(false);
  const signedOutRef = useRef(false);

  const ids = useMemo(() => [...new Set(rawIds.split(/\s+/).filter(Boolean))], [rawIds]);
  const exceedsLimit = ids.length > BULK_BLOCK_MAX_IDENTIFIERS;

  const mutation = useMutation<BulkBlockResponse, Error, { ids: string[]; reason: string }>({
    mutationFn: async ({ ids, reason }) => {
      const res = await adminFetch('/admin/api/abuse/bulk-block', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kilo_user_emails_or_ids: ids, block_reason: reason }),
      });
      return parseBulkBlockResponse(res);
    },
    onSuccess: (response, { reason }) => {
      if (signedOutRef.current) return;
      setResult(response);
      setSubmittedReason(reason.trim());
      if (!response.success && response.batchFailure) setRawIds(response.foundIds.join('\n'));
    },
    onError: err => {
      if (signedOutRef.current) return;
      setResult({ success: false, error: err.message, foundIds: [] });
    },
  });
  const resetMutation = mutation.reset;

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      signedOutRef.current = true;
      setSignedOut(true);
      setRawIds('');
      setReason('');
      setResult(null);
      setSubmittedReason('');
      resetMutation();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [resetMutation]);

  if (signedOut) {
    return null;
  }

  return (
    <div className="bg-background rounded-lg border p-6">
      <h2 className="mb-4 text-lg font-semibold">Bulk Block Users</h2>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="ids">kilo_user_emails_or_ids (space/newline separated)</Label>
          <Textarea
            id="ids"
            placeholder="e.g.&#10;usr_123 usr_456&#10;usr_789"
            value={rawIds}
            onChange={e => setRawIds(e.target.value)}
            disabled={mutation.isPending}
            rows={8}
          />
          <div className="text-muted-foreground text-xs">
            Parsed {ids.length.toLocaleString()} unique IDs or emails. Limit:{' '}
            {BULK_BLOCK_MAX_IDENTIFIERS.toLocaleString()} per request.
          </div>
          {exceedsLimit && (
            <Alert variant="destructive">
              <AlertDescription>
                Split the list into requests of at most{' '}
                {BULK_BLOCK_MAX_IDENTIFIERS.toLocaleString()} IDs or emails.
              </AlertDescription>
            </Alert>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="reason">Block reason</Label>
          <Input
            id="reason"
            placeholder="e.g. abuse/spam/chargeback"
            value={reason}
            onChange={e => setReason(e.target.value)}
          />

          <div className="flex items-center gap-2 pt-2">
            <Button
              onClick={() => {
                if (signedOutRef.current) return;
                setResult(null);
                mutation.mutate({ ids, reason });
              }}
              disabled={!ids.length || exceedsLimit || !reason.trim() || mutation.isPending}
              variant="destructive"
            >
              {mutation.isPending ? 'Blocking…' : 'Bulk Block'}
            </Button>

            {result && !result.success && !result.batchFailure && result.foundIds.length > 0 && (
              <Button
                variant="outline"
                onClick={() => {
                  setRawIds(result.foundIds.join('\n'));
                  setResult(null);
                }}
              >
                Keep only valid ids
              </Button>
            )}
          </div>

          {result && !result.success && (
            <Alert variant="destructive" className="mt-2">
              <AlertDescription>{result.error}</AlertDescription>
            </Alert>
          )}

          {result?.success && (
            <Alert className="mt-2">
              <AlertDescription>
                Updated {result.updatedCount.toLocaleString()} users with reason &ldquo;
                {submittedReason}&rdquo;. Already blocked:{' '}
                {result.alreadyBlockedCount.toLocaleString()}.
                {result.skippedCount > 0 &&
                  ` No longer eligible: ${result.skippedCount.toLocaleString()}.`}
              </AlertDescription>
            </Alert>
          )}
        </div>
      </div>
    </div>
  );
}

type RecentBlockRow = {
  blocked_reason: string;
  date: string;
  blocked_by_kilo_user_id: string | null;
  blocked_by_email: string | null;
  blocked_count: number;
};

function formatBlockedBy(
  row: Pick<RecentBlockRow, 'blocked_by_email' | 'blocked_by_kilo_user_id'>
) {
  return row.blocked_by_email ?? row.blocked_by_kilo_user_id ?? 'Unknown';
}

function RecentBlocksTab() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [unblockTarget, setUnblockTarget] = useState<RecentBlockRow | null>(null);
  const [showSingleUserGroups, setShowSingleUserGroups] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const signedOutRef = useRef(false);

  const { data, isLoading, isError, error } = useQuery(
    trpc.admin.bulkBlock.recentBlocks.queryOptions(undefined, { enabled: !signedOut })
  );

  const unblockMutation = useMutation(
    trpc.admin.bulkBlock.unblockRecentBlock.mutationOptions({
      onSuccess: result => {
        if (signedOutRef.current) return;
        setUnblockTarget(null);
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.bulkBlock.recentBlocks.queryKey(),
        });
        toast.success(`Unblocked ${result.updatedCount.toLocaleString()} users`);
      },
      onError: error => {
        if (signedOutRef.current) return;
        toast.error(error.message || 'Failed to unblock users');
      },
    })
  );
  const resetUnblockMutation = unblockMutation.reset;

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      signedOutRef.current = true;
      setSignedOut(true);
      const queryKey = trpc.admin.bulkBlock.recentBlocks.queryKey();
      void queryClient.cancelQueries({ queryKey });
      queryClient.removeQueries({ queryKey });
      setUnblockTarget(null);
      setShowSingleUserGroups(false);
      resetUnblockMutation();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      const queryKey = trpc.admin.bulkBlock.recentBlocks.queryKey();
      void queryClient.cancelQueries({ queryKey });
      queryClient.removeQueries({ queryKey });
    };
  }, [queryClient, resetUnblockMutation, trpc]);

  if (signedOut) {
    return null;
  }

  const allRows = data ?? [];
  const rows = showSingleUserGroups ? allRows : allRows.filter(row => row.blocked_count > 1);
  const hiddenCount = allRows.length - rows.length;

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Recent Bulk Blocks</CardTitle>
          <CardDescription>
            Blocked accounts grouped by reason, block date, and admin.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="mb-4 flex items-center gap-2">
            <Checkbox
              id="show-single-user-groups"
              checked={showSingleUserGroups}
              onCheckedChange={checked => setShowSingleUserGroups(checked === true)}
            />
            <Label htmlFor="show-single-user-groups" className="text-sm font-normal">
              Show single-user groups
              {hiddenCount > 0 && !showSingleUserGroups && (
                <span className="text-muted-foreground ml-1">
                  ({hiddenCount.toLocaleString()} hidden)
                </span>
              )}
            </Label>
          </div>
          {isError ? (
            <Alert variant="destructive">
              <AlertDescription>
                {error?.message || 'Failed to load recent bulk blocks'}
              </AlertDescription>
            </Alert>
          ) : isLoading ? (
            <div className="text-muted-foreground py-8 text-center text-sm">Loading…</div>
          ) : rows.length === 0 ? (
            <div className="text-muted-foreground py-8 text-center">
              {allRows.length === 0
                ? 'No blocked accounts found'
                : 'No multi-user block groups found'}
            </div>
          ) : (
            <div className="rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Block Reason</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead>Blocked By</TableHead>
                    <TableHead className="text-right">Accounts Blocked</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map(row => (
                    <TableRow
                      key={`${row.blocked_reason}-${row.date}-${row.blocked_by_kilo_user_id ?? 'unknown'}`}
                    >
                      <TableCell className="font-medium">
                        <code className="bg-muted rounded px-2 py-1 text-sm">
                          {row.blocked_reason}
                        </code>
                      </TableCell>
                      <TableCell className="text-muted-foreground text-sm">{row.date}</TableCell>
                      <TableCell className="text-muted-foreground text-sm">
                        {row.blocked_by_kilo_user_id ? (
                          <Link
                            href={`/admin/users/${encodeURIComponent(row.blocked_by_kilo_user_id)}`}
                            className="text-primary hover:underline"
                          >
                            {formatBlockedBy(row)}
                          </Link>
                        ) : (
                          'Unknown'
                        )}
                      </TableCell>
                      <TableCell className="p-0 text-right">
                        <Link
                          href={`/admin/users?${new URLSearchParams({ notesSearch: row.blocked_reason, sortBy: 'blocked_at', sortOrder: 'desc', blockedStatus: 'blocked' })}`}
                          className="text-primary hover:underline block px-4 py-2"
                        >
                          {row.blocked_count.toLocaleString()} users
                        </Link>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setUnblockTarget(row)}
                          disabled={unblockMutation.isPending}
                        >
                          Unblock
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
      <AlertDialog
        open={unblockTarget !== null}
        onOpenChange={open => {
          if (!open && !unblockMutation.isPending) {
            setUnblockTarget(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Unblock this bulk block?</AlertDialogTitle>
            <AlertDialogDescription>
              {unblockTarget && (
                <>
                  This will unblock {unblockTarget.blocked_count.toLocaleString()} users with reason
                  &ldquo;{unblockTarget.blocked_reason}&rdquo; from {unblockTarget.date}, blocked by{' '}
                  {formatBlockedBy(unblockTarget)}. This cannot be undone automatically.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={unblockMutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={!unblockTarget || unblockMutation.isPending}
              onClick={() => {
                if (!unblockTarget || signedOutRef.current) return;
                unblockMutation.mutate({
                  blocked_reason: unblockTarget.blocked_reason,
                  date: unblockTarget.date,
                  blocked_by_kilo_user_id: unblockTarget.blocked_by_kilo_user_id,
                });
              }}
            >
              {unblockMutation.isPending ? 'Unblocking...' : 'Confirm unblock'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

const tabTriggerClass =
  'text-muted-foreground hover:text-foreground data-[state=active]:border-foreground data-[state=active]:text-foreground rounded-none border-b-2 border-transparent px-0 py-3 text-sm font-medium transition-colors data-[state=active]:border-0 data-[state=active]:border-b-2 data-[state=active]:bg-transparent data-[state=active]:shadow-none';

const DEFAULT_TAB = 'bulk-block';

export function AbuseBulkBlock() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [signedOut, setSignedOut] = useState(false);
  const activeTab = searchParams.get('tab') || DEFAULT_TAB;

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      setSignedOut(true);
      const queryKey = trpc.admin.bulkBlock.recentBlocks.queryKey();
      void queryClient.cancelQueries({ queryKey });
      queryClient.removeQueries({ queryKey });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [queryClient, trpc]);

  if (signedOut) {
    return null;
  }

  function setActiveTab(tab: string) {
    const params = new URLSearchParams(searchParams);
    if (tab === DEFAULT_TAB) {
      params.delete('tab');
    } else {
      params.set('tab', tab);
    }
    const qs = params.toString();
    router.push(qs ? `?${qs}` : window.location.pathname);
  }

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab}>
      <TabsList className="h-auto w-full justify-start gap-6 rounded-none border-b bg-transparent p-0">
        <TabsTrigger value="bulk-block" className={tabTriggerClass}>
          Block Users
        </TabsTrigger>
        <TabsTrigger value="recent" className={tabTriggerClass}>
          Recent Blocks
        </TabsTrigger>
      </TabsList>
      <TabsContent value="bulk-block" className="mt-4">
        <BulkBlockTab />
      </TabsContent>
      <TabsContent value="recent" className="mt-4">
        {activeTab === 'recent' && <RecentBlocksTab />}
      </TabsContent>
    </Tabs>
  );
}
