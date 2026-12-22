import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { OrganizationsPageHeader } from '@/components/organizations/OrganizationsPageHeader';
import { PageLayout } from '@/components/PageLayout';

export default function OrganizationsLoading() {
  return (
    <PageLayout title="Organizations">
      <div className="flex min-w-0 flex-col gap-6" aria-busy="true">
        <span role="status" className="sr-only">
          Loading organizations…
        </span>

        <OrganizationsPageHeader action={<Skeleton className="h-11 w-full sm:w-40" />} />

        <div className="grid min-w-0 grid-cols-1 gap-4">
          {Array.from({ length: 3 }, (_, index) => (
            <Card key={index} className="w-full min-w-0">
              <CardContent className="p-4 sm:p-6">
                <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center sm:gap-4">
                    <Skeleton className="size-12 shrink-0 rounded-lg" />
                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <Skeleton className="h-5 w-40 max-w-full" />
                        <Skeleton className="h-5 w-16 shrink-0 rounded-full" />
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center gap-3">
                        <Skeleton className="h-4 w-24 max-w-full" />
                        <Skeleton className="h-4 w-20 max-w-full" />
                      </div>
                    </div>
                  </div>
                  <Skeleton className="h-4 w-24 shrink-0 self-start sm:self-center" />
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      </div>
    </PageLayout>
  );
}
