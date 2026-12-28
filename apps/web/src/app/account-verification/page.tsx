import { redirect } from 'next/navigation';
import { Suspense } from 'react';
import { StytchClient } from '@/components/auth/StytchClient';
import { AccountCreationScreen } from '@/components/auth/AccountCreationScreen';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { resolveAccountVerificationRedirect } from '@/lib/account-verification';

export default async function AccountVerificationPage({ searchParams }: AppPageProps) {
  const user = await getUserFromAuthOrRedirect('/users/sign_in');
  const params = await searchParams;
  const rawCallback = params.callbackPath;
  const callbackStr = typeof rawCallback === 'string' ? rawCallback : null;

  // Never process telemetry_id or mutate verification state on GET: top-level
  // cross-site navigations carry the session cookie and would allow an attacker
  // to bind an attacker-chosen Stytch fingerprint (including BLOCK /
  // SMART_RATE_LIMIT_BANNED) to the victim's account. Unverified users must
  // collect a fresh telemetry ID in StytchClient and POST it to
  // /api/auth/account-verification (which enforces same-origin admission).
  if (user.has_validation_stytch !== null) {
    redirect(resolveAccountVerificationRedirect(user, callbackStr));
  }

  return (
    <>
      <Suspense fallback={null}>
        <StytchClient />
      </Suspense>
      <AccountCreationScreen />
    </>
  );
}
