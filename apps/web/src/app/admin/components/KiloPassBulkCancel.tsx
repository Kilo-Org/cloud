'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import { useMutation } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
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
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { toast } from 'sonner';
import Link from 'next/link';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import {
  KILO_PASS_BULK_CANCEL_MAX_EMAILS as MAX_EMAILS,
  KILO_PASS_BULK_CANCEL_MAX_REASON_LENGTH as MAX_REASON_LENGTH,
  type KiloPassBulkCancelResultRow as ResultRow,
  type KiloPassBulkCancelResultStatus as BulkResultStatus,
} from '@/lib/admin/kilo-pass-bulk-cancel';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseEmails(raw: string): { valid: string[]; invalid: string[] } {
  const tokens = raw
    .split(/[\s,]+/)
    .map(t => t.trim().toLowerCase())
    .filter(Boolean);
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    if (EMAIL_REGEX.test(token)) {
      valid.push(token);
    } else {
      invalid.push(token);
    }
  }
  return { valid, invalid };
}

const statusLabel: Record<BulkResultStatus, string> = {
  cancelled: 'Cancelled',
  cancelled_and_refunded: 'Cancelled and refunded',
  skipped_no_user: 'User not found',
  skipped_no_subscription: 'No Kilo Pass',
  skipped_already_canceled: 'Already cancelled',
  skipped_store_managed: 'App Store managed',
  error: 'Error',
};

const statusBadgeClass: Record<BulkResultStatus, string> = {
  cancelled: 'bg-green-500/20 text-green-400 ring-1 ring-green-500/20',
  cancelled_and_refunded: 'bg-green-500/20 text-green-400 ring-1 ring-green-500/20',
  skipped_no_user: 'bg-zinc-500/20 text-zinc-400 ring-1 ring-zinc-500/20',
  skipped_no_subscription: 'bg-zinc-500/20 text-zinc-400 ring-1 ring-zinc-500/20',
  skipped_already_canceled: 'bg-yellow-500/20 text-yellow-400 ring-1 ring-yellow-500/20',
  skipped_store_managed: 'bg-blue-500/20 text-blue-400 ring-1 ring-blue-500/20',
  error: 'bg-red-500/20 text-red-400 ring-1 ring-red-500/20',
};

const statusGroupOrder: BulkResultStatus[] = [
  'cancelled_and_refunded',
  'cancelled',
  'error',
  'skipped_store_managed',
  'skipped_already_canceled',
  'skipped_no_subscription',
  'skipped_no_user',
];

function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function KiloPassBulkCancel() {
  const trpc = useTRPC();
  const { isSuperadmin, isPermissionResolved, isError } = useAdminPermissions();
  const [rawEmails, setRawEmails] = useState('');
  const [reason, setReason] = useState('');
  const [refundLatestPayment, setRefundLatestPayment] = useState(true);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const signedOutRef = useRef(false);

  const { valid: emails, invalid: invalidEmails } = useMemo(
    () => parseEmails(rawEmails),
    [rawEmails]
  );
  const overLimit = emails.length > MAX_EMAILS;

  const mutation = useMutation(
    trpc.admin.kiloPass.cancelAndRefundKiloPassBulk.mutationOptions({
      onSuccess: outcome => {
        if (signedOutRef.current) return;
        toast.success(
          `Done. Cancelled ${outcome.summary.cancelled}, skipped ${outcome.summary.skipped}, errored ${outcome.summary.errored}.`
        );
      },
      onError: err => {
        if (signedOutRef.current) return;
        toast.error(err.message || 'Bulk cancel failed');
      },
    })
  );
  const resetMutation = mutation.reset;

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      signedOutRef.current = true;
      setSignedOut(true);
      setRawEmails('');
      setReason('');
      setRefundLatestPayment(true);
      setConfirmOpen(false);
      resetMutation();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [resetMutation]);

  const canAct = isPermissionResolved && isSuperadmin;
  const canSubmit =
    canAct && emails.length > 0 && !overLimit && reason.trim().length > 0 && !mutation.isPending;

  function handleSubmitClick() {
    if (signedOutRef.current || !canSubmit) return;
    setConfirmOpen(true);
  }

  function handleConfirm() {
    if (signedOutRef.current) return;
    setConfirmOpen(false);
    mutation.mutate({ emails, reason: reason.trim(), refundLatestPayment });
  }

  const results = mutation.data?.results;
  const summary = mutation.data?.summary;
  const actionLabel = refundLatestPayment ? 'Cancel + refund + block' : 'Cancel + block';
  const alertRefundText = refundLatestPayment
    ? 'refunds the latest paid invoice,'
    : 'does not refund Stripe payments,';

  const groupedResults = useMemo(() => {
    if (!results) return null;
    const groups = new Map<BulkResultStatus, ResultRow[]>();
    for (const row of results) {
      const list = groups.get(row.status) ?? [];
      list.push(row);
      groups.set(row.status, list);
    }
    return groups;
  }, [results]);

  if (signedOut) {
    return null;
  }

  return (
    <div className="flex flex-col gap-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Input</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="emails">Emails (newline- or comma-separated, max {MAX_EMAILS})</Label>
            <Textarea
              id="emails"
              rows={10}
              placeholder="alice@example.com&#10;bob@example.com&#10;..."
              value={rawEmails}
              onChange={e => setRawEmails(e.target.value)}
              disabled={!canAct}
            />
            <div className="text-muted-foreground flex flex-wrap gap-x-4 text-xs">
              <span>{emails.length.toLocaleString()} valid unique emails</span>
              {invalidEmails.length > 0 && (
                <span className="text-red-400">
                  {invalidEmails.length} invalid token{invalidEmails.length === 1 ? '' : 's'}{' '}
                  ignored
                </span>
              )}
              {overLimit && <span className="text-red-400">Over limit of {MAX_EMAILS}</span>}
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="reason">Reason (required)</Label>
            <Input
              id="reason"
              placeholder="e.g. abuse/chargeback-fraud/policy-violation"
              maxLength={MAX_REASON_LENGTH}
              value={reason}
              onChange={e => setReason(e.target.value)}
              disabled={!canAct}
            />
          </div>

          <div className="bg-muted/30 flex items-start gap-3 rounded-md border p-3">
            <Checkbox
              id="refund-latest-payment"
              checked={refundLatestPayment}
              onCheckedChange={setRefundLatestPayment}
              disabled={mutation.isPending || !canAct}
              className="accent-primary focus:ring-ring"
            />
            <div className="space-y-1">
              <Label htmlFor="refund-latest-payment" className="text-sm font-medium">
                Refund latest paid invoice
              </Label>
              <p className="text-muted-foreground text-sm">
                Leave checked to refund the latest paid Stripe invoice for each cancelled Kilo Pass.
                Uncheck to cancel and block without refunding Stripe payments.
              </p>
            </div>
          </div>

          {isError ? (
            <Alert>
              <AlertDescription>
                The permission check failed. Reload the page to try again.
              </AlertDescription>
            </Alert>
          ) : !isPermissionResolved ? (
            <Alert>
              <AlertDescription>Checking permissions…</AlertDescription>
            </Alert>
          ) : !isSuperadmin ? (
            <Alert>
              <AlertDescription>
                Superadmin access is required to cancel and refund Kilo Pass subscriptions.
              </AlertDescription>
            </Alert>
          ) : null}

          <Alert>
            <AlertDescription>
              For each email: cancels the Stripe subscription immediately, {alertRefundText} resets
              balance to $0, blocks the account if not already blocked, and inserts an admin note
              tagged <code>[bulk]</code>. Each user runs in its own DB transaction; partial failures
              leave successful users committed.
            </AlertDescription>
          </Alert>

          <div className="flex items-center gap-3">
            <Button variant="destructive" disabled={!canSubmit} onClick={handleSubmitClick}>
              {mutation.isPending ? 'Processing…' : actionLabel}
            </Button>
            {mutation.isPending && (
              <span className="text-muted-foreground text-sm">
                Running sequentially, please wait…
              </span>
            )}
          </div>
        </CardContent>
      </Card>

      {summary && results && groupedResults && (
        <Card>
          <CardHeader>
            <CardTitle>Results</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
              <SummaryStat label="Total" value={summary.total.toString()} />
              <SummaryStat
                label="Refunded total"
                value={formatUsd(summary.totalRefundedCents)}
                highlight
              />
              <SummaryStat label="Cancelled" value={summary.cancelled.toString()} />
              <SummaryStat label="Skipped" value={summary.skipped.toString()} />
              <SummaryStat label="Errored" value={summary.errored.toString()} />
            </div>

            {statusGroupOrder.map(status => {
              const rows = groupedResults.get(status);
              if (!rows || rows.length === 0) return null;
              return (
                <div key={status} className="space-y-2">
                  <div className="flex items-center gap-2">
                    <Badge className={statusBadgeClass[status]}>{statusLabel[status]}</Badge>
                    <span className="text-muted-foreground text-sm">
                      {rows.length} {rows.length === 1 ? 'user' : 'users'}
                    </span>
                  </div>
                  <div className="rounded-md border">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Email</TableHead>
                          <TableHead>User</TableHead>
                          <TableHead className="text-right">Refunded</TableHead>
                          <TableHead className="text-right">Balance reset</TableHead>
                          <TableHead>Notes</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {rows.map(row => (
                          <TableRow key={row.email}>
                            <TableCell className="font-mono text-xs">{row.email}</TableCell>
                            <TableCell className="text-xs">
                              {row.userId ? (
                                <Link
                                  className="text-primary hover:underline"
                                  href={`/admin/users/${encodeURIComponent(row.userId)}`}
                                >
                                  {row.userId}
                                </Link>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs">
                              {row.refundedAmountCents != null
                                ? formatUsd(row.refundedAmountCents)
                                : '—'}
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs">
                              {row.balanceResetAmountUsd != null
                                ? `$${row.balanceResetAmountUsd.toFixed(2)}`
                                : '—'}
                            </TableCell>
                            <TableCell className="text-xs">
                              {row.status === 'error' ? (
                                <span className="text-red-400">{row.error}</span>
                              ) : row.status === 'skipped_store_managed' ? (
                                <span className="text-muted-foreground">
                                  Refund must be initiated via the App Store. The customer needs to
                                  contact Apple Support.
                                </span>
                              ) : (row.status === 'cancelled' ||
                                  row.status === 'cancelled_and_refunded') &&
                                row.blockOutcome === 'already_blocked' ? (
                                <span className="text-muted-foreground">
                                  Account was already blocked
                                </span>
                              ) : (row.status === 'cancelled' ||
                                  row.status === 'cancelled_and_refunded') &&
                                row.blockOutcome === 'superadmin_not_blocked' ? (
                                <span className="text-muted-foreground">
                                  Account is a superadmin and was not blocked
                                </span>
                              ) : (
                                ''
                              )}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm bulk cancel</AlertDialogTitle>
            <AlertDialogDescription>
              {refundLatestPayment
                ? 'Cancel Kilo Pass, refund the latest paid invoice, and block'
                : 'Cancel Kilo Pass without refunding Stripe payments and block'}{' '}
              {emails.length} {emails.length === 1 ? 'user' : 'users'}. This is irreversible.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={handleConfirm}>
              {actionLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function SummaryStat({
  label,
  value,
  highlight,
}: {
  label: string;
  value: string;
  highlight?: boolean;
}) {
  return (
    <div className="bg-muted/50 rounded-lg border p-3">
      <div className="text-muted-foreground text-xs">{label}</div>
      <div className={`font-mono text-lg font-semibold ${highlight ? 'text-green-400' : ''}`}>
        {value}
      </div>
    </div>
  );
}
