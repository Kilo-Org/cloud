import { headers } from 'next/headers';
import { getUserFromAuth, userOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { createTRPCContextFromAuth } from '@kilocode/web-shared/lib/trpc/init';
import { isNewSession } from '@/lib/cloud-agent/session-type';
import { LegacySessionViewer } from '@/components/cloud-agent-next/LegacySessionViewer';
import { CloudChatPageWrapperNext } from './CloudChatPageWrapperNext';
import { PrefetchedCloudChat } from '@/components/cloud-agent-next/server/PrefetchedCloudChat';
import { readKnownModels } from '@/components/cloud-agent-next/server/read-known-models';
import { redirectToSessionScope } from '@/components/cloud-agent-next/server/redirect-to-session-scope';

type PageProps = {
  searchParams: Promise<{ sessionId?: string; at?: string }>;
};

export default async function PersonalCloudChatPage({ searchParams }: PageProps) {
  const requestHeaders = await headers();
  const auth = await getUserFromAuth({
    adminOnly: false,
    DANGEROUS_allowBlockedUsers: true,
    requestHeaders,
  });
  const user = await userOrRedirect(auth, '/users/sign_in?callbackPath=/cloud/chat', {
    requestHeaders,
  });
  const trpcContext = createTRPCContextFromAuth(auth, { headersList: requestHeaders });
  const { sessionId, at } = await searchParams;

  if (sessionId && !isNewSession(sessionId)) return <LegacySessionViewer sessionId={sessionId} />;
  let prefetchedSession: Awaited<ReturnType<typeof redirectToSessionScope>> | undefined;
  if (sessionId) {
    prefetchedSession = await redirectToSessionScope({
      sessionId,
      userId: user.id,
      organizationId: null,
      anchorMessageId: at ?? null,
    });
  }

  const knownModels = await readKnownModels(user.id);
  const page = <CloudChatPageWrapperNext currentUserId={user.id} knownModels={knownModels} />;
  return sessionId ? (
    <PrefetchedCloudChat
      sessionId={sessionId}
      organizationId={null}
      trpcContext={trpcContext}
      prefetchedSession={prefetchedSession}
    >
      {page}
    </PrefetchedCloudChat>
  ) : (
    page
  );
}
