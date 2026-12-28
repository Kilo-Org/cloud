import { Suspense } from 'react';
import { RequestLogsPage } from '@/components/organizations/request-logs/RequestLogsPage';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';

export default async function PersonalRequestLogsPage() {
  await getUserFromAuthOrRedirect();

  return (
    <Suspense>
      <RequestLogsPage scope={{ kind: 'personal' }} />
    </Suspense>
  );
}
