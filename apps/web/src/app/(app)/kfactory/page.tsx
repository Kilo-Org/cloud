import { notFound, redirect } from 'next/navigation';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { throwIfSessionCheckUnavailable } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { getKFactoryBrowserAccess } from '@/lib/kfactory/browser-access';
import { KFactoryViewer } from './viewer';
import { loadKFactoryViewer } from './viewer-data';
import { parseKFactoryViewerQuery } from './viewer-query';

export default async function KFactoryPage({
  searchParams,
}: {
  searchParams?: Promise<NextAppSearchParams>;
} = {}) {
  const auth = await getUserFromAuth({ adminOnly: false });
  throwIfSessionCheckUnavailable(auth);
  if (auth.authFailedResponse?.status === 401) {
    redirect('/users/sign_in?callbackPath=/kfactory');
  }
  if (!auth.user) notFound();

  const parsed = parseKFactoryViewerQuery(searchParams ? await searchParams : {});
  const access = await getKFactoryBrowserAccess(auth.user.id, auth.credential);
  if (access === 'denied') notFound();
  if (access === 'unavailable') {
    return <KFactoryViewer data={{ status: 'unavailable' }} query={parsed.query} />;
  }

  const data = await loadKFactoryViewer(auth.user.id, parsed);
  return <KFactoryViewer data={data} query={parsed.query} />;
}
