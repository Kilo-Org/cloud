import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { PageLayout } from '@/components/PageLayout';

export default function InvoicesLoading() {
  return (
    <PageLayout title="Invoices" subtitle={<Skeleton className="h-4 w-64 max-w-full" />}>
      <div className="flex flex-col gap-6" aria-busy="true">
        <span role="status" className="sr-only">
          Loading invoices…
        </span>

        {/* Billing email row skeleton */}
        <div className="bg-card flex flex-col gap-3 rounded-xl border border-border p-4 sm:flex-row sm:items-center sm:justify-between sm:p-6">
          <div className="flex items-start gap-3">
            <Skeleton className="size-4 shrink-0" />
            <div className="flex flex-col gap-2">
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-4 w-48 max-w-full" />
            </div>
          </div>
          <Skeleton className="h-9 w-full sm:w-44" />
        </div>

        {/* Invoice cards skeleton */}
        <div className="flex flex-col gap-4">
          {Array.from({ length: 3 }, (_, index) => (
            <Card key={index}>
              <CardHeader>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex min-w-0 flex-col gap-2">
                    <Skeleton className="h-5 w-40 max-w-full" /> {/* Invoice title */}
                    <Skeleton className="h-4 w-24" /> {/* Date */}
                  </div>
                  <Skeleton className="h-5 w-14 rounded-full" /> {/* Status badge */}
                </div>
              </CardHeader>
              <CardContent>
                <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                  <Skeleton className="h-8 w-24" /> {/* Amount */}
                  <div className="flex gap-2">
                    <Skeleton className="h-8 w-24" /> {/* View button */}
                    <Skeleton className="h-8 w-28" /> {/* PDF button */}
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      </div>
    </PageLayout>
  );
}
