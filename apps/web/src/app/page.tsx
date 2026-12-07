import { getProfileRedirectPath } from '@/lib/user/profile-redirect-path';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { throwIfSessionCheckUnavailable } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { browserLandingPath } from '@/lib/app-link-safe-redirect';
import { redirect } from 'next/navigation';

export default async function Home() {
  const auth = await getUserFromAuth({ adminOnly: false });
  throwIfSessionCheckUnavailable(auth);
  const { user } = auth;
  if (!user) {
    redirect('/users/sign_in');
  }
  redirect(browserLandingPath(await getProfileRedirectPath(user)));
}
