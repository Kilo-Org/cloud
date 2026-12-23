import 'server-only';
import { redirect } from 'next/navigation';
import { and, eq } from 'drizzle-orm';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { sessionScopeHref } from '@/lib/cloud-agent/session-resume-target';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';

/** The primary session fields the chat page needs for its scope check and prefetch. */
export type ResolvedChatSession = {
  session_id: string;
  organization_id: string | null;
  cloud_agent_session_id: string | null;
};

/**
 * The stream refuses a session outside the chat page's account scope, so a link
 * from another scope goes to the chat page that owns the session. It stays when
 * the user cannot open that page: the chat then shows the denial. A chat that
 * this client created and the server does not know yet also stays.
 *
 * Returns the resolved session row when it belongs to the current scope, so the
 * page can reuse the primary lookup for its prefetch.
 */
export async function redirectToSessionScope({
  sessionId,
  userId,
  organizationId,
  anchorMessageId,
  resolvedAuth,
  requestHeaders,
}: {
  sessionId: string;
  userId: string;
  organizationId: string | null;
  anchorMessageId: string | null;
  resolvedAuth?: GetAuthResponse;
  requestHeaders?: Headers;
}): Promise<ResolvedChatSession | null> {
  const [session] = await db
    .select({
      session_id: cli_sessions_v2.session_id,
      organization_id: cli_sessions_v2.organization_id,
      cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
    })
    .from(cli_sessions_v2)
    .where(and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, userId)))
    .limit(1);
  if (!session) return null;
  const href = sessionScopeHref(session, organizationId, anchorMessageId);
  if (!href) return session;
  if (session.organization_id) {
    const target = await getAuthorizedOrgContext(session.organization_id, undefined, {
      surface: 'server-component',
      resolvedAuth,
      requestHeaders,
    });
    if (!target.success) return null;
  }
  redirect(href);
}
