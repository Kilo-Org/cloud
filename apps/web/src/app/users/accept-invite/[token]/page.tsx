import { getBrowserSignInOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { AcceptInviteConfirmation } from './AcceptInviteConfirmation';
import { buildAcceptInviteCallbackPath, buildAcceptInviteSignInUrl } from './paths';

type AcceptInvitePageProps = {
  params: Promise<{ token: string }>;
};

export default async function AcceptInvitePage({ params }: AcceptInvitePageProps) {
  const { token } = await params;
  const callbackPath = buildAcceptInviteCallbackPath(token);
  const { user } = await getBrowserSignInOrRedirect(buildAcceptInviteSignInUrl(callbackPath));

  return (
    <AcceptInviteConfirmation
      token={token}
      callbackPath={callbackPath}
      userId={user.id}
      email={user.google_user_email}
    />
  );
}
