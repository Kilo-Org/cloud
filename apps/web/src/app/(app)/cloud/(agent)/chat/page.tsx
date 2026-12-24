import { Suspense } from 'react';
import { isNewSession } from '@/lib/cloud-agent/session-type';
import { LegacySessionViewer } from '@/components/cloud-agent-next/LegacySessionViewer';
import { CloudChatPageWrapperNext } from './CloudChatPageWrapperNext';
import { PrefetchedCloudChat } from '@/components/cloud-agent-next/server/PrefetchedCloudChat';
import { readKnownModels } from '@/components/cloud-agent-next/server/read-known-models';
import { redirectToSessionScope } from '@/components/cloud-agent-next/server/redirect-to-session-scope';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';

type PageProps = {
  searchParams: Promise<{ sessionId?: string; at?: string }>;
};

export default async function PersonalCloudChatPage({ searchParams }: PageProps) {
  const [{ sessionId, at }, { auth, user }] = await Promise.all([
    searchParams,
    getServerComponentUserOrRedirect('/users/sign_in?callbackPath=/cloud/chat'),
  ]);

  if (sessionId && !isNewSession(sessionId)) return <LegacySessionViewer sessionId={sessionId} />;
  const [prefetchedSession, knownModels] = sessionId
    ? await Promise.all([
        redirectToSessionScope({
          sessionId,
          userId: user.id,
          organizationId: null,
          anchorMessageId: at ?? null,
          resolvedAuth: auth,
        }),
        readKnownModels(user.id),
      ])
    : [undefined, await readKnownModels(user.id)];
  const page = <CloudChatPageWrapperNext currentUserId={user.id} knownModels={knownModels} />;
  return sessionId ? (
    <>
      {page}
      <Suspense fallback={null}>
        <PrefetchedCloudChat
          sessionId={sessionId}
          organizationId={null}
          prefetchedSession={prefetchedSession}
          resolvedAuth={auth}
        />
      </Suspense>
    </>
  ) : (
    page
  );
}
