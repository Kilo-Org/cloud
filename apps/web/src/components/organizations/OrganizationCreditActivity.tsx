'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { formatMicrodollars } from '@/lib/admin-utils';
import { formatIsoDateString_UsaDateOnlyFormat } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

const EXPIRY_TIMESTAMP_FORMATTER = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'UTC',
  timeZoneName: 'short',
});

const NON_RETRYABLE_QUERY_ERROR_CODES = new Set([
  'BAD_REQUEST',
  'FORBIDDEN',
  'METHOD_NOT_SUPPORTED',
  'NOT_FOUND',
  'UNAUTHORIZED',
]);

function isRetryableQueryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true;
  const candidate = error as {
    data?: { code?: unknown };
    shape?: { data?: { code?: unknown } };
  };
  const code = candidate.data?.code ?? candidate.shape?.data?.code;
  return typeof code !== 'string' || !NON_RETRYABLE_QUERY_ERROR_CODES.has(code);
}

function formatSignedCreditAmount(amount_mUsd: number): string {
  const amount = formatMicrodollars(Math.abs(amount_mUsd));
  return amount_mUsd < 0 ? `-${amount}` : `+${amount}`;
}

function formatExpiryTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return EXPIRY_TIMESTAMP_FORMATTER.format(date);
}

function formatActivityDescription(entry: {
  description: string | null;
  credit_category: string | null;
}): string {
  const description = entry.description?.trim();
  if (description) return description;
  const category = entry.credit_category?.trim();
  if (!category) return 'Credit activity';
  const humanized = category.replace(/[:_-]+/g, ' ').trim();
  return humanized.charAt(0).toUpperCase() + humanized.slice(1);
}

export function OrganizationCreditActivity({ organizationId }: { organizationId: string }) {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [previousCursors, setPreviousCursors] = useState<Array<string | undefined>>([]);

  const activity = useQuery(
    trpc.organizations.creditTransactionsPage.queryOptions({
      organizationId,
      ...(cursor === undefined ? {} : { cursor }),
    })
  );
  const isLoading = activity.isPending || Boolean((activity as { isLoading?: boolean }).isLoading);
  const errorRetryable = isRetryableQueryError(activity.error);

  const goToNextPage = (nextCursor: string) => {
    setPreviousCursors(previous => [...previous, cursor]);
    setCursor(nextCursor);
  };

  const goToPreviousPage = () => {
    if (previousCursors.length === 0) return;
    setCursor(previousCursors[previousCursors.length - 1]);
    setPreviousCursors(previous => previous.slice(0, -1));
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Credit activity</CardTitle>
        <CardDescription>
          Kilo Pass issuances, bonuses, grants, purchases, and adjustments for this organization.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {isLoading ? (
          <p className="text-muted-foreground text-sm">Loading credit activity...</p>
        ) : activity.isError ? (
          <div className="space-y-2" role="alert">
            <p className="text-destructive text-sm">Could not load credit activity.</p>
            {errorRetryable && (
              <Button variant="outline" onClick={() => void activity.refetch()}>
                Try again
              </Button>
            )}
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Description</TableHead>
                <TableHead>Amount</TableHead>
                <TableHead>Expires</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {activity.data?.entries.map(entry => (
                <TableRow key={entry.id}>
                  <TableCell>{formatIsoDateString_UsaDateOnlyFormat(entry.created_at)}</TableCell>
                  <TableCell>{formatActivityDescription(entry)}</TableCell>
                  <TableCell>{formatSignedCreditAmount(entry.amount_microdollars)}</TableCell>
                  <TableCell>
                    {entry.expiry_date
                      ? formatExpiryTimestamp(String(entry.expiry_date))
                      : 'Does not expire'}
                  </TableCell>
                </TableRow>
              ))}
              {(activity.data?.entries.length ?? 0) === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className="text-muted-foreground text-center">
                    No credit activity yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        )}
        {!isLoading &&
          !activity.isError &&
          activity.data &&
          (previousCursors.length > 0 || activity.data.nextCursor !== null) && (
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                disabled={previousCursors.length === 0}
                onClick={goToPreviousPage}
              >
                Previous
              </Button>
              <Button
                variant="outline"
                disabled={!activity.data?.nextCursor}
                onClick={() => {
                  const nextCursor = activity.data?.nextCursor;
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
