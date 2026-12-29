import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { PageContainer } from '@/components/layouts/PageContainer';
import { SetPageTitle } from '@/components/SetPageTitle';
import { Skeleton } from '@/components/ui/skeleton';
import { resolveKFactoryPageAccess } from '@/lib/kfactory/page-access';
import { KFactoryViewer } from './viewer';
import { loadKFactoryViewer, type KFactoryViewerData } from './viewer-data';
import { parseKFactoryViewerQuery, type ParsedKFactoryViewerQuery } from './viewer-query';

function KFactoryViewerLoading() {
  return (
    <PageContainer fullBleed className="max-w-[1520px] gap-3 p-3 md:p-6">
      <SetPageTitle title="KFactory" />
      <div role="status" aria-busy="true" className="space-y-3">
        <span className="sr-only">Loading KFactory…</span>
        <div className="flex items-center justify-between gap-2" aria-hidden="true">
          <Skeleton className="h-6 w-36" />
          <Skeleton className="h-8 w-20" />
        </div>
        <div
          className="grid min-w-0 overflow-clip rounded-xl border md:min-h-[calc(100dvh-8rem)] md:grid-cols-[minmax(13rem,23%)_minmax(0,1fr)]"
          aria-hidden="true"
        >
          <div className="space-y-2 border-b bg-surface-inset p-3 md:border-r md:border-b-0">
            <Skeleton className="h-5 w-24" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </div>
          <div className="space-y-3 p-4 md:p-6">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-24 w-full" />
          </div>
        </div>
      </div>
    </PageContainer>
  );
}

async function KFactoryViewerContent({
  ownerId,
  parsed,
}: {
  ownerId: string;
  parsed: ParsedKFactoryViewerQuery;
}) {
  const data: KFactoryViewerData = await loadKFactoryViewer(ownerId, parsed);
  return <KFactoryViewer data={data} query={parsed.query} />;
}

export default async function KFactoryPage({
  searchParams,
}: {
  searchParams?: Promise<NextAppSearchParams>;
} = {}) {
  const access = await resolveKFactoryPageAccess({ kind: 'personal', callbackPath: '/kfactory' });
  if (access.status === 'not_found') notFound();

  const parsed = parseKFactoryViewerQuery(searchParams ? await searchParams : {});
  if (access.status === 'unavailable') {
    return <KFactoryViewer data={{ status: 'unavailable' }} query={parsed.query} />;
  }

  return (
    <Suspense fallback={<KFactoryViewerLoading />}>
      <KFactoryViewerContent ownerId={access.ownerId} parsed={parsed} />
    </Suspense>
  );
}
