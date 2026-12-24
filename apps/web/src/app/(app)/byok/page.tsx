import { Suspense } from 'react';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { PersonalBYOKPageClient } from './PersonalBYOKPageClient';
import { PersonalBYOKPrefetch } from './PersonalBYOKPrefetch';

export default async function PersonalBYOKPage() {
  const { auth } = await getServerComponentUserOrRedirect();

  return (
    <>
      <Suspense>
        <PersonalBYOKPageClient />
      </Suspense>
      <Suspense fallback={null}>
        <PersonalBYOKPrefetch resolvedAuth={auth} />
      </Suspense>
    </>
  );
}
