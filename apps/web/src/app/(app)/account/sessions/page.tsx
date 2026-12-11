import { headers } from 'next/headers';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { PageLayout } from '@/components/PageLayout';
import { describeUserAgent } from '@/lib/auth/sign-in-method-change-request';
import { SessionsPageContent } from './SessionsPageContent';

export default async function SessionsPage() {
  const user = await getUserFromAuthOrRedirect('/users/sign_in');
  const currentBrowserLabel = describeUserAgent((await headers()).get('user-agent'));

  return (
    <PageLayout title="Sessions & devices" subtitle="Review where your Kilo account is signed in.">
      <SessionsPageContent
        key={user.id}
        currentBrowserLabel={currentBrowserLabel}
        currentUserId={user.id}
      />
    </PageLayout>
  );
}
