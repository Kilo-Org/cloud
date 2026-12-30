import { Suspense } from 'react';
import { isNewSession } from '@/lib/cloud-agent/session-type';
import { LegacySessionViewer } from '@/components/cloud-agent-next/LegacySessionViewer';
import { CloudChatPageWrapperNext } from './CloudChatPageWrapperNext';
import { PrefetchedCloudChat } from '@/components/cloud-agent-next/server/PrefetchedCloudChat';
import { readKnownModels } from '@/components/cloud-agent-next/server/read-known-models';
import { redirectToSessionScope } from '@/components/cloud-agent-next/server/redirect-to-session-scope';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import { renderOrgAuthFailure } from '@/components/organizations/render-org-auth-failure';

type PageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ sessionId?: string; at?: string }>;
};

export default async function OrganizationCloudChatPage({ params, searchParams }: PageProps) {
  const [{ id }, { sessionId, at }, auth] = await Promise.all([
    params,
    searchParams,
    getServerComponentAuth(),
  ]);
  const organizationId = decodeURIComponent(id);
  const isChatBranch = !sessionId || isNewSession(sessionId);
  const speculativeUserId = auth.user?.id;

  // Both lookups only need the resolved params and authenticated user, so start
  // them alongside organization authorization and await them after it succeeds.
  // Guard the rejects so an unused speculative failure cannot surface as an
  // unhandled rejection; awaiting the original promise still propagates redirects.
  const speculativeSessionScope =
    isChatBranch && sessionId && speculativeUserId
      ? redirectToSessionScope({
          sessionId,
          userId: speculativeUserId,
          organizationId,
          anchorMessageId: at ?? null,
          resolvedAuth: auth,
        })
      : undefined;
  speculativeSessionScope?.catch(() => {});
  const speculativeKnownModels =
    isChatBranch && speculativeUserId ? readKnownModels(speculativeUserId) : undefined;
  speculativeKnownModels?.catch(() => {});

  const result = await getAuthorizedOrgContext(organizationId, undefined, {
    surface: 'server-component',
    resolvedAuth: auth,
  });
  if (!result.success) {
    return renderOrgAuthFailure({ organizationId, result });
  }

  if (isChatBranch) {
    const [prefetchedSession, knownModels] = sessionId
      ? await Promise.all([
          speculativeSessionScope ??
            redirectToSessionScope({
              sessionId,
              userId: result.data.user.id,
              organizationId,
              anchorMessageId: at ?? null,
              resolvedAuth: auth,
            }),
          speculativeKnownModels ?? readKnownModels(result.data.user.id),
        ])
      : [undefined, await (speculativeKnownModels ?? readKnownModels(result.data.user.id))];
    const page = (
      <CloudChatPageWrapperNext
        organizationId={organizationId}
        organizationName={result.data.organization.name}
        organizationRole={result.data.user.role}
        currentUserId={result.data.user.id}
        knownModels={knownModels}
      />
    );
    return sessionId ? (
      <>
        {page}
        <Suspense fallback={null}>
          <PrefetchedCloudChat
            sessionId={sessionId}
            organizationId={organizationId}
            prefetchedSession={prefetchedSession}
            resolvedAuth={auth}
          />
        </Suspense>
      </>
    ) : (
      page
    );
  }

  return <LegacySessionViewer sessionId={sessionId} organizationId={organizationId} />;
}
