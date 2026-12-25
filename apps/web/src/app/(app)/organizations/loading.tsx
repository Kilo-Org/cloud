import { Skeleton } from '@/components/ui/skeleton';
import { OrganizationsPageHeader } from '@/components/organizations/OrganizationsPageHeader';
import { ORGANIZATION_LIST_GRID } from '@/components/organizations/OrganizationCard';
import { PageLayout } from '@/components/PageLayout';

const SKELETON_ROW_COUNT = 3;

export default function OrganizationsLoading() {
  return (
    <PageLayout title="Personal workspace">
      <div className="flex w-full min-w-0 flex-col gap-6" aria-busy="true">
        <span role="status" className="sr-only">
          Loading organizations…
        </span>

        <OrganizationsPageHeader
          action={<Skeleton className="h-11 w-40 max-w-full sm:h-9 sm:pointer-coarse:h-11" />}
        />

        <div
          className="bg-surface-raised border-border min-w-0 overflow-hidden rounded-xl border"
          aria-hidden="true"
        >
          <div className={`border-border border-b px-4 py-2.5 sm:px-5 ${ORGANIZATION_LIST_GRID}`}>
            <Skeleton className="h-3 w-28 max-w-full" />
            <Skeleton className="hidden h-3 w-12 lg:block" />
            <Skeleton className="hidden h-3 w-16 lg:block" />
          </div>
          <div className="divide-y divide-border">
            {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
              <div
                key={index}
                className={`flex min-w-0 items-center justify-between gap-3 p-4 sm:gap-4 sm:px-5 sm:py-4 ${ORGANIZATION_LIST_GRID}`}
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2 lg:contents">
                  <Skeleton className="size-10 shrink-0 rounded-lg lg:col-start-1 lg:row-start-1" />
                  <div className="flex min-w-0 flex-1 flex-col gap-2 lg:col-start-1 lg:row-start-1 lg:pl-13">
                    <Skeleton className="h-5 w-40 max-w-full" />
                    <Skeleton className="h-4 w-24 max-w-full" />
                  </div>
                  <div className="flex min-w-0 basis-full flex-wrap items-center gap-x-4 gap-y-1 pl-13 lg:contents">
                    <Skeleton className="h-5 w-16 shrink-0 rounded-full lg:col-start-2 lg:row-start-1" />
                    <Skeleton className="h-4 w-24 max-w-full lg:col-start-3 lg:row-start-1" />
                  </div>
                </div>
                <div className="flex min-h-11 shrink-0 items-center lg:col-start-4 lg:row-start-1 lg:justify-self-end">
                  <Skeleton className="size-4 rounded-sm sm:hidden" />
                  <Skeleton className="hidden h-11 w-32 rounded-md sm:block" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </PageLayout>
  );
}
