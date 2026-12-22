import { getProfileRedirectPath } from '@/lib/user/profile-redirect-path';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { throwIfSessionCheckUnavailable } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { browserLandingPath } from '@/lib/app-link-safe-redirect';
import { LOCAL_SIGN_OUT_SCOPE, SIGN_OUT_SCOPE_PARAM } from '@/lib/auth/sign-out-scope';
import { redirect } from 'next/navigation';

type HomeProps = {
  searchParams: Promise<{ signout_scope?: string | string[] }>;
};

export default async function Home({ searchParams }: HomeProps) {
  const auth = await getUserFromAuth({ adminOnly: false });
  throwIfSessionCheckUnavailable(auth);
  const { user } = auth;
  if (!user) {
    // A browser-local sign-out lands here with its marker: keeping it on the way to sign-in
    // preserves the banner that separates it from a confirmed global sign-out.
    const scope = (await searchParams).signout_scope;
    const firstScope = Array.isArray(scope) ? scope[0] : scope;
    redirect(
      firstScope === LOCAL_SIGN_OUT_SCOPE
        ? `/users/sign_in?${SIGN_OUT_SCOPE_PARAM}=${LOCAL_SIGN_OUT_SCOPE}`
        : '/users/sign_in'
    );
  }
  redirect(browserLandingPath(await getProfileRedirectPath(user)));
}
// arm64-bench
