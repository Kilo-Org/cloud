import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { Suspense } from 'react';
import { StytchClient } from '@/components/auth/StytchClient';
import { AccountCreationScreen } from '@/components/auth/AccountCreationScreen';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { completeAccountVerification } from '@/lib/account-verification';

export default async function AccountVerificationPage({ searchParams }: AppPageProps) {
  const user = await getUserFromAuthOrRedirect('/users/sign_in');
  const params = await searchParams;
  const telemetry_id = typeof params.telemetry_id === 'string' ? params.telemetry_id : null;
  const rawCallback = params.callbackPath;
  const callbackStr = typeof rawCallback === 'string' ? rawCallback : null;

  const { status: stytchStatus, redirectUrl } = await completeAccountVerification(user, {
    telemetryId: telemetry_id,
    callbackPath: callbackStr,
    headers: await headers(),
  });

  if (redirectUrl !== null) {
    redirect(redirectUrl);
  }

  return (
    <>
      {stytchStatus === null && (
        <Suspense fallback={null}>
          <StytchClient />
        </Suspense>
      )}
      <AccountCreationScreen />
    </>
  );
}
