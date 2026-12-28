import { redirect } from 'next/navigation';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
// Single source of truth for the device-auth code shape. The shared
// `isOpenclawAdvisorCallback` helper applies the same regex on the
// callback-path side so the page-level guard here and the signup
// attribution in /users/after-sign-in can't drift.
import { DEVICE_AUTH_CODE_FORMAT } from '@/lib/signup-source';

type PageProps = {
  searchParams: Promise<{ code?: string }>;
};

export default async function OpenclawAdvisorPage({ searchParams }: PageProps) {
  const params = await searchParams;
  const rawCode = params.code;
  const code = rawCode && DEVICE_AUTH_CODE_FORMAT.test(rawCode) ? rawCode : undefined;

  // Short-circuit BEFORE the auth redirect when the code is missing or
  // malformed. Otherwise an unauthenticated visit to
  // `/openclaw-advisor` (no code, or `?code=garbage`) would set
  // `callbackPath=/openclaw-advisor` on the sign-in redirect and send the
  // user through sign-in with no device-auth request to approve.
  if (!code) {
    redirect('/');
  }

  // code has already been validated against [A-Za-z0-9-]{1,16}, so no
  // per-char encoding is needed when building the inner callback path.
  // The outer encodeURIComponent around the whole callbackPath is still
  // required so the `?` and `=` it contains travel as a single query-param
  // value into /users/sign_in.
  const callbackPath = `/openclaw-advisor?code=${code}`;
  await getUserFromAuthOrRedirect(
    `/users/sign_in?callbackPath=${encodeURIComponent(callbackPath)}`
  );

  // Same rationale as above: `code` is validated, so percent-encoding is redundant.
  redirect(`/device-auth?code=${code}`);
}
