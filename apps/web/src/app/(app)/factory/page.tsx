import { notFound, redirect } from 'next/navigation';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { throwIfSessionCheckUnavailable } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { PageLayout } from '@/components/PageLayout';
import { getFactoryBrowserAccess } from '@/lib/factory/browser-access';

export default async function FactoryPage() {
  const auth = await getUserFromAuth({ adminOnly: false });
  throwIfSessionCheckUnavailable(auth);
  if (auth.authFailedResponse?.status === 401) {
    redirect('/users/sign_in?callbackPath=/factory');
  }
  if (!auth.user) notFound();

  const access = await getFactoryBrowserAccess(auth.user.id, auth.credential);
  if (access === 'denied') notFound();

  return (
    <PageLayout title="Factory">
      <p className="text-muted-foreground text-sm">
        {access === 'unavailable'
          ? 'Factory is temporarily unavailable. Try again in a moment.'
          : 'No Factory plans yet.'}
      </p>
    </PageLayout>
  );
}
