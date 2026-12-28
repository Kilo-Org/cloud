import { notFound } from 'next/navigation';
import { resolveKFactoryPageAccess } from '@/lib/kfactory/page-access';
import { KFactoryViewer } from './viewer';
import { loadKFactoryViewer } from './viewer-data';
import { parseKFactoryViewerQuery } from './viewer-query';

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

  const data = await loadKFactoryViewer(access.ownerId, parsed);
  return <KFactoryViewer data={data} query={parsed.query} />;
}
