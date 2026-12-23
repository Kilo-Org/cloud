import { notFound, redirect } from 'next/navigation';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { throwIfSessionCheckUnavailable } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { PageLayout } from '@/components/PageLayout';
import { getKFactoryBrowserAccess } from '@/lib/kfactory/browser-access';

export default async function KFactoryPage() {
  const auth = await getUserFromAuth({ adminOnly: false });
  throwIfSessionCheckUnavailable(auth);
  if (auth.authFailedResponse?.status === 401) {
    redirect('/users/sign_in?callbackPath=/kfactory');
  }
  if (!auth.user) notFound();

  const access = await getKFactoryBrowserAccess(auth.user.id, auth.credential);
  if (access === 'denied') notFound();

  return (
    <PageLayout title="KFactory">
      <p className="text-muted-foreground text-sm">
        {access === 'unavailable'
          ? 'KFactory is temporarily unavailable. Try again in a moment.'
          : 'No KFactory plans yet.'}
      </p>
    </PageLayout>
  );
}
