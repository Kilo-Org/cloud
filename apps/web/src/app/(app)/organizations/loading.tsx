import { Skeleton } from '@/components/ui/skeleton';
import { OrganizationsPageHeader } from '@/components/organizations/OrganizationsPageHeader';
import { PageLayout } from '@/components/PageLayout';

export default function OrganizationsLoading() {
  return (
    <PageLayout title="Organizations">
      <div className="mx-auto flex w-full min-w-0 max-w-4xl flex-col gap-6" aria-busy="true">
        <span role="status" className="sr-only">
          Loading organizations…
        </span>

        <OrganizationsPageHeader action={<Skeleton className="h-11 w-40 max-w-full" />} />

        <div
          className="bg-surface-raised border-border divide-y divide-border rounded-xl border"
          aria-hidden="true"
        >
          {Array.from({ length: 3 }, (_, index) => (
            <div
              key={index}
              className="flex min-w-0 items-center justify-between gap-3 p-4 sm:gap-4 sm:px-5 sm:py-4"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <Skeleton className="size-10 shrink-0 rounded-lg" />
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
              <div className="flex min-h-11 shrink-0 items-center">
                <Skeleton className="size-4 rounded-sm sm:hidden" />
                <Skeleton className="hidden h-11 w-32 rounded-md sm:block" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </PageLayout>
  );
}
