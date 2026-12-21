import { redirect } from 'next/navigation';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { throwIfSessionCheckUnavailable } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

export default async function KiloClawSuccessLayout({ children }: { children: React.ReactNode }) {
  const auth = await getUserFromAuth({ adminOnly: false });
  throwIfSessionCheckUnavailable(auth);
  const { user } = auth;
  if (!user) {
    redirect('/users/sign_in?callbackPath=/payments/kiloclaw/success');
  }
  return <>{children}</>;
}
