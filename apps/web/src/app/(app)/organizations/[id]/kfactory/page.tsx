import { notFound } from 'next/navigation';
import { resolveKFactoryPageAccess } from '@/lib/kfactory/page-access';
import { canonicalKFactoryOrganizationId } from '@/lib/kfactory/workspace';
import { KFactoryViewer } from '../../../kfactory/viewer';
import { loadKFactoryViewer } from '../../../kfactory/viewer-data';
import { parseKFactoryViewerQuery } from '../../../kfactory/viewer-query';

export default async function OrganizationKFactoryPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<NextAppSearchParams>;
}) {
  const rawOrganizationId = (await params).id;
  const organizationId = canonicalKFactoryOrganizationId(rawOrganizationId);
  if (organizationId === null) notFound();

  const access = await resolveKFactoryPageAccess({
    kind: 'organization',
    organizationId,
    callbackPath: `/organizations/${organizationId}/kfactory`,
  });
  if (access.status === 'not_found') notFound();

  const parsed = parseKFactoryViewerQuery(searchParams ? await searchParams : {});
  const basePath = `/organizations/${organizationId}/kfactory`;
  if (access.status === 'unavailable') {
    return (
      <KFactoryViewer data={{ status: 'unavailable' }} query={parsed.query} basePath={basePath} />
    );
  }

  const data = await loadKFactoryViewer(access.ownerId, parsed);
  return <KFactoryViewer data={data} query={parsed.query} basePath={basePath} />;
}
