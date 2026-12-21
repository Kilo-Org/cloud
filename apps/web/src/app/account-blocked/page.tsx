import { redirect } from 'next/navigation';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { throwIfSessionCheckUnavailable } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { BlockedNotification } from '@/components/auth/BlockedNotification';

export default async function AccountBlockedPage() {
  const auth = await getUserFromAuth({ adminOnly: false, DANGEROUS_allowBlockedUsers: true });
  throwIfSessionCheckUnavailable(auth);
  const { user } = auth;
  if (!user) {
    redirect('/users/sign_in');
  } else if (!isBlockedAccount(user)) {
    redirect('/profile');
  }

  return <BlockedNotification />;
}
