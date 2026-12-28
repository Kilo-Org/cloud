import { redirect } from 'next/navigation';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { resolvePostAuthRedirect } from '@/lib/account-verification';

export default async function CustomerSourceSurveyPage({ searchParams }: AppPageProps) {
  const user = await getUserFromAuthOrRedirect('/users/sign_in');
  const params = await searchParams;
  const rawCallback = params.callbackPath;
  const callbackPath = typeof rawCallback === 'string' ? rawCallback : null;

  redirect(resolvePostAuthRedirect(user, callbackPath));
}
