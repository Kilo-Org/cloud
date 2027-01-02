import { getInvoiceStatusTone, type InvoiceStatusTone } from '@kilocode/app-shared/commerce';
import type { BillingHistoryEntry } from '@/lib/subscriptions/subscription-center';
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
import { cn, formatCents, formatIsoDateString_UsaDateOnlyFormat } from '@/lib/utils';

function formatCreditAmount(amountMicrodollars: number): string {
  return `$${(amountMicrodollars / 1_000_000).toFixed(2)}`;
}

export function BillingHistoryTable({
  variant,
  entries,
  hasMore,
  onLoadMore,
  isLoading = false,
  formatCredits = formatCreditAmount,
}: {
  variant: 'stripe' | 'credits';
  entries: BillingHistoryEntry[];
  hasMore: boolean;
  onLoadMore: () => void;
  isLoading?: boolean;
  formatCredits?: (amountMicrodollars: number) => string;
}) {
  const headerCellClassName = 'h-14 bg-muted/20 px-4 text-sm font-semibold';
  const bodyCellClassName = 'px-4 py-4';

  return (
    <div className="space-y-3">
      {variant === 'credits' ? (
        <div className="divide-y overflow-hidden rounded-xl border sm:hidden">
          {entries.length === 0 ? (
            <div className="text-muted-foreground px-4 py-10 text-center text-sm">
              No billing history yet.
            </div>
          ) : (
            entries.map(entry =>
              entry.kind === 'credits' ? (
                <div key={entry.id} className="space-y-2 p-4 text-sm">
                  <div className="flex items-start justify-between gap-3">
                    <span className="text-muted-foreground tabular-nums">
                      {formatIsoDateString_UsaDateOnlyFormat(entry.date)}
                    </span>
                    <span className="shrink-0 font-medium tabular-nums">
                      {formatCredits(entry.amountMicrodollars)}
                    </span>
                  </div>
                  <p>{entry.description}</p>
                </div>
              ) : null
            )
          )}
        </div>
      ) : null}
      <div
        className={cn(
          'overflow-x-auto rounded-xl border',
          variant === 'credits' && 'hidden sm:block'
        )}
      >
        <Table className={variant === 'stripe' ? 'table-fixed' : undefined}>
          <TableHeader className="bg-muted/20">
            <TableRow className="hover:bg-transparent">
              <TableHead className={headerCellClassName}>Date</TableHead>
              {variant === 'stripe' ? (
                <TableHead className={cn(headerCellClassName, 'w-32 text-right')}>Amount</TableHead>
              ) : (
                <TableHead className={headerCellClassName}>Description</TableHead>
              )}
              <TableHead
                className={cn(headerCellClassName, variant === 'stripe' ? 'w-28' : 'text-right')}
              >
                {variant === 'stripe' ? 'Status' : 'Amount'}
              </TableHead>
              {variant === 'stripe' ? (
                <TableHead className={cn(headerCellClassName, 'w-24')}>Invoice</TableHead>
              ) : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {entries.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={variant === 'stripe' ? 4 : 3}
                  className="text-muted-foreground px-4 py-10 text-center"
                >
                  No billing history yet.
                </TableCell>
              </TableRow>
            ) : (
              entries.map(entry => (
                <TableRow key={entry.id}>
                  <TableCell className={cn(bodyCellClassName, 'tabular-nums')}>
                    {formatIsoDateString_UsaDateOnlyFormat(entry.date)}
                  </TableCell>
                  {entry.kind === 'stripe' ? (
                    <>
                      <TableCell className={cn(bodyCellClassName, 'text-right tabular-nums')}>
                        {formatCents(entry.amountCents, entry.currency)}
                      </TableCell>
                      <TableCell className={bodyCellClassName}>
                        <InvoiceStatusBadge status={entry.status} />
                      </TableCell>
                      <TableCell className={bodyCellClassName}>
                        {entry.invoiceUrl ? (
                          <a
                            href={entry.invoiceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-primary hover:underline"
                          >
                            View
                          </a>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                    </>
                  ) : (
                    <>
                      <TableCell className={bodyCellClassName}>{entry.description}</TableCell>
                      <TableCell className={cn(bodyCellClassName, 'text-right tabular-nums')}>
                        {formatCredits(entry.amountMicrodollars)}
                      </TableCell>
                    </>
                  )}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      {hasMore ? (
        <Button variant="outline" onClick={onLoadMore} disabled={isLoading}>
          {isLoading ? 'Loading...' : 'Show more'}
        </Button>
      ) : null}
    </div>
  );
}

const STATUS_TONE_CLASSES = {
  success: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400',
  warning: 'border-amber-500/30 bg-amber-500/10 text-amber-400',
  danger: 'border-destructive/30 bg-destructive/10 text-destructive',
  neutral: 'border-muted-foreground/30 bg-muted/20 text-muted-foreground',
} satisfies Record<InvoiceStatusTone, string>;

function InvoiceStatusBadge({ status }: { status: string }) {
  const label = status.replace(/_/g, ' ');
  const colorClass = STATUS_TONE_CLASSES[getInvoiceStatusTone(status)];

  return (
    <Badge variant="outline" className={cn('capitalize', colorClass)}>
      {label}
    </Badge>
  );
}
