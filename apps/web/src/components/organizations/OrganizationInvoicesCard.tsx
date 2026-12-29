'use client';

import { useState } from 'react';
import { useOrganizationInvoicesPage } from '@/app/api/organizations/hooks';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';
import { ExternalLink, FileText, DollarSign } from 'lucide-react';
import type { UnifiedInvoice } from '@/types/billing';
import type { TimePeriod } from '@kilocode/web-shared/lib/organizations/organization-types';
import { formatCents, formatIsoDateString_UsaDateOnlyFormat } from '@/lib/utils';

type Props = {
  organizationId: string;
  timePeriod?: TimePeriod;
};

type PaginationState = {
  scopeKey: string;
  cursor: string | undefined;
  previousCursors: Array<string | undefined>;
};

function InvoiceRow({ invoice }: { invoice: UnifiedInvoice }) {
  return (
    <div className="border-border flex items-center justify-between border-b py-3 last:border-b-0">
      <div className="flex items-center gap-3">
        <FileText className="text-muted-foreground h-4 w-4" />
        <div className="min-w-30">
          <div className="text-sm font-medium">
            {invoice.number || `Invoice ${invoice.id.slice(-8)}`}
          </div>
          <div className="text-muted-foreground text-xs">
            {formatIsoDateString_UsaDateOnlyFormat(new Date(invoice.created * 1000))} •{' '}
            {invoice.status}
          </div>
        </div>
        {invoice.description && (
          <div className="text-muted-foreground pl-10 text-center text-sm">
            {invoice.description}
          </div>
        )}
      </div>
      <div className="flex-1 px-4"></div>
      <div className="flex items-center gap-4">
        <div className="text-right">
          <div className="text-sm font-medium">
            {formatCents(invoice.amount_due, invoice.currency)}
          </div>
        </div>
        <Badge variant="secondary-outline" className="w-16 text-xs">
          {invoice.invoice_type === 'seats' ? 'Seats' : 'Top-up'}
        </Badge>

        {invoice.hosted_invoice_url && (
          <a
            href={invoice.hosted_invoice_url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-sm text-blue-600 transition-colors hover:text-blue-300"
          >
            View
            <ExternalLink className="h-3 w-3" />
          </a>
        )}
        {invoice.invoice_pdf && (
          <a
            href={invoice.invoice_pdf}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-sm text-blue-600 transition-colors hover:text-blue-300"
          >
            PDF
            <ExternalLink className="h-3 w-3" />
          </a>
        )}
      </div>
    </div>
  );
}

export function OrganizationInvoicesCard({ organizationId, timePeriod = 'month' }: Props) {
  const scopeKey = `${organizationId}:${timePeriod}`;
  const [pagination, setPagination] = useState<PaginationState>(() => ({
    scopeKey,
    cursor: undefined,
    previousCursors: [],
  }));
  const activePagination: PaginationState =
    pagination.scopeKey === scopeKey
      ? pagination
      : { scopeKey, cursor: undefined, previousCursors: [] };
  if (pagination.scopeKey !== scopeKey) {
    setPagination(activePagination);
  }
  const { cursor, previousCursors } = activePagination;

  const {
    data: page,
    isLoading,
    error,
  } = useOrganizationInvoicesPage(organizationId, timePeriod, cursor);

  const goToNextPage = (nextCursor: string) => {
    setPagination({
      scopeKey,
      cursor: nextCursor,
      previousCursors: [...previousCursors, cursor],
    });
  };

  const goToPreviousPage = () => {
    if (previousCursors.length === 0) return;
    setPagination({
      scopeKey,
      cursor: previousCursors[previousCursors.length - 1],
      previousCursors: previousCursors.slice(0, -1),
    });
  };

  if (error) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Invoices</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="text-destructive text-sm">Failed to load invoices: {error.message}</div>
          {previousCursors.length > 0 && (
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="outline" onClick={goToPreviousPage}>
                Previous
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    );
  }

  const invoices = page?.entries ?? [];
  const hasMore = page?.hasMore ?? false;
  const nextCursor = page?.nextCursor ?? null;
  const showPagination =
    !isLoading &&
    page !== undefined &&
    (previousCursors.length > 0 || hasMore || nextCursor !== null);

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <DollarSign className="mr-2 inline h-5 w-5" />
          Invoices
        </CardTitle>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="space-y-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <div
                key={i}
                className="border-border flex items-center justify-between border-b py-3 last:border-b-0"
              >
                <div className="flex items-center gap-3">
                  <Skeleton className="h-4 w-4" />
                  <div>
                    <Skeleton className="mb-1 h-4 w-32" />
                    <Skeleton className="h-3 w-24" />
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <Skeleton className="h-4 w-16" />
                  <div className="flex gap-2">
                    <Skeleton className="h-4 w-8" />
                    <Skeleton className="h-4 w-6" />
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : invoices.length === 0 ? (
          <div className="text-muted-foreground py-4 text-sm">
            No invoices found for this organization.
          </div>
        ) : (
          <div className="space-y-0">
            {invoices.map(invoice => (
              <InvoiceRow key={invoice.id} invoice={invoice} />
            ))}
          </div>
        )}
        {showPagination && (
          <div className="mt-4 flex justify-end gap-2">
            <Button
              variant="outline"
              disabled={previousCursors.length === 0}
              onClick={goToPreviousPage}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              disabled={!hasMore || !nextCursor}
              onClick={() => {
                if (nextCursor) goToNextPage(nextCursor);
              }}
            >
              Next
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
