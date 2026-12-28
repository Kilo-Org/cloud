'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertCircle, Download, ExternalLink, FileText, Mail, RefreshCw } from 'lucide-react';
import { getInvoiceStatusTone, type InvoiceStatusTone } from '@kilocode/app-shared/commerce';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import type { BadgeVariantProps } from '@/components/ui/badge-variants';
import { Button } from '@/components/ui/button';
import type { UnifiedInvoice } from '@/types/billing';
import { formatCents, formatDate } from '@/lib/utils';
import { ChangeBillingEmailDialog } from '@/components/invoices/ChangeBillingEmailDialog';
import { PageLayout } from '@/components/PageLayout';

type InvoiceStatusVariant = NonNullable<BadgeVariantProps['variant']>;

const STATUS_VARIANTS = {
  success: 'new',
  warning: 'warning',
  danger: 'destructive',
  neutral: 'secondary',
} satisfies Record<InvoiceStatusTone, InvoiceStatusVariant>;

function getStatusVariant(status: string): InvoiceStatusVariant {
  return STATUS_VARIANTS[getInvoiceStatusTone(status)];
}

function formatStatusLabel(status: string): string {
  if (!status) return 'Unknown';
  return status.charAt(0).toUpperCase() + status.slice(1);
}

export function InvoicesErrorState({ retryable }: { retryable: boolean }) {
  return (
    <PageLayout title="Invoices" subtitle="View and download invoices for your Kilo Code account.">
      <div
        role="alert"
        className="border-status-destructive-border bg-status-destructive-surface text-status-destructive flex flex-col gap-3 rounded-xl border p-6"
      >
        <div className="flex items-start gap-3">
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div className="flex flex-col gap-1">
            <h2 className="type-heading text-status-destructive">
              {retryable ? 'Unable to load invoices' : 'Billing profile unavailable'}
            </h2>
            <p className="type-body text-status-destructive">
              {retryable
                ? 'We could not reach the billing service. Check your connection and try again.'
                : 'We could not load your billing profile. Contact support and we will help you get this sorted.'}
            </p>
          </div>
        </div>
        {retryable ? (
          <div>
            <Button
              type="button"
              variant="outline"
              className="pointer-coarse:min-h-11"
              onClick={() => window.location.reload()}
            >
              <RefreshCw aria-hidden="true" />
              Try again
            </Button>
          </div>
        ) : (
          <div>
            <Button asChild variant="outline" className="pointer-coarse:min-h-11">
              <a href="https://kilo.ai/support" target="_blank" rel="noopener noreferrer">
                <ExternalLink aria-hidden="true" />
                Contact support
              </a>
            </Button>
          </div>
        )}
      </div>
    </PageLayout>
  );
}

export function InvoicesPageClient({
  invoices,
  billingEmail,
}: {
  invoices: UnifiedInvoice[];
  billingEmail: string;
}) {
  const [currentBillingEmail, setCurrentBillingEmail] = useState(billingEmail);

  useEffect(() => {
    setCurrentBillingEmail(billingEmail);
  }, [billingEmail]);

  return (
    <PageLayout title="Invoices" subtitle="View and download invoices for your Kilo Code account.">
      <div className="bg-card flex flex-col gap-3 rounded-xl border border-border p-4 sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div className="flex min-w-0 items-start gap-3">
          <Mail className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <p className="type-label text-muted-foreground">Billing email</p>
            <p className="type-body text-foreground font-mono break-all">
              {currentBillingEmail || 'No billing email set'}
            </p>
          </div>
        </div>
        <ChangeBillingEmailDialog
          currentEmail={currentBillingEmail}
          onEmailUpdated={setCurrentBillingEmail}
        >
          <Button variant="outline" className="pointer-coarse:min-h-11 w-full sm:w-auto">
            <Mail aria-hidden="true" />
            Change billing email
          </Button>
        </ChangeBillingEmailDialog>
      </div>

      {invoices.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-4 p-6 text-center sm:p-8">
            <div className="bg-secondary text-muted-foreground flex size-12 items-center justify-center rounded-full border border-border">
              <FileText className="size-5" aria-hidden="true" />
            </div>
            <div className="flex max-w-md flex-col gap-1.5">
              <h2 className="type-heading text-foreground">No invoices yet</h2>
              <p className="type-body text-muted-foreground">
                Invoices appear here after you purchase credits or start a subscription. Add credits
                or review your subscriptions to get started.
              </p>
            </div>
            <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
              <Button asChild className="pointer-coarse:min-h-11">
                <Link href="/credits">Add credits</Link>
              </Button>
              <Button asChild variant="outline" className="pointer-coarse:min-h-11">
                <Link href="/subscriptions">View subscriptions</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="flex flex-col gap-4">
          {invoices.map(invoice => (
            <Card key={invoice.id}>
              <CardHeader>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <CardTitle className="font-mono text-base break-all tabular-nums">
                      Invoice {invoice.number || invoice.id.slice(-8)}
                    </CardTitle>
                    <p className="text-muted-foreground mt-1 text-sm">
                      {formatDate(invoice.created)}
                    </p>
                    {invoice.description && (
                      <CardDescription className="mt-2">{invoice.description}</CardDescription>
                    )}
                  </div>
                  <Badge variant={getStatusVariant(invoice.status)}>
                    {formatStatusLabel(invoice.status)}
                  </Badge>
                </div>
              </CardHeader>
              <CardContent>
                <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                  <p className="font-mono text-2xl font-bold tabular-nums">
                    {formatCents(invoice.amount_due, invoice.currency)}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {invoice.hosted_invoice_url && (
                      <Button
                        asChild
                        variant="outline"
                        size="sm"
                        className="pointer-coarse:min-h-11"
                      >
                        <a
                          href={invoice.hosted_invoice_url}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <ExternalLink aria-hidden="true" />
                          View invoice
                        </a>
                      </Button>
                    )}
                    {invoice.invoice_pdf && (
                      <Button
                        asChild
                        variant="outline"
                        size="sm"
                        className="pointer-coarse:min-h-11"
                      >
                        <a href={invoice.invoice_pdf} target="_blank" rel="noopener noreferrer">
                          <Download aria-hidden="true" />
                          Download PDF
                        </a>
                      </Button>
                    )}
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </PageLayout>
  );
}
