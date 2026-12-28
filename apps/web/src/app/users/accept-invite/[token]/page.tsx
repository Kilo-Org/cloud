import { getBrowserSignInOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { AcceptInviteConfirmation } from './AcceptInviteConfirmation';

type AcceptInvitePageProps = {
  params: Promise<{ token: string }>;
};

export default async function AcceptInvitePage({ params }: AcceptInvitePageProps) {
  const { token } = await params;
  const callbackPath = `/users/accept-invite/${encodeURIComponent(token)}`;
  const { user } = await getBrowserSignInOrRedirect(
    `/users/sign_in?callbackPath=${encodeURIComponent(callbackPath)}`
  );

  return (
    <AcceptInviteConfirmation
      token={token}
      callbackPath={callbackPath}
      userId={user.id}
      email={user.google_user_email}
    />
  );
}
