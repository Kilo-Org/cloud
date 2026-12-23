import 'server-only';
import * as Sentry from '@sentry/nextjs';
import { redirect } from 'next/navigation';
import {
  loadCliSessionWithMetadata,
  type AuthorizedCliSessionRow,
} from '@/routers/cli-sessions-v2-router';
import { sessionScopeHref } from '@/lib/cloud-agent/session-resume-target';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';

/**
 * The stream refuses a session outside the chat page's account scope, so a link
 * from another scope goes to the chat page that owns the session. It stays when
 * the user cannot open that page: the chat then shows the denial. A chat that
 * this client created and the server does not know yet also stays.
 *
 * The session row is loaded once and returned directly on same-scope navigation
 * so the bounded prefetch reuses it instead of reading it again.
 */
export async function redirectToSessionScope({
  sessionId,
  userId,
  organizationId,
  anchorMessageId,
}: {
  sessionId: string;
  userId: string;
  organizationId: string | null;
  anchorMessageId: string | null;
}): Promise<AuthorizedCliSessionRow | null> {
  const row = await loadCliSessionWithMetadata(sessionId, userId).catch((error: unknown) => {
    Sentry.captureException(error);
    return null;
  });
  if (!row) return null;
  const href = sessionScopeHref(row.session, organizationId, anchorMessageId);
  if (!href) return row;
  if (row.session.organization_id) {
    const target = await getAuthorizedOrgContext(row.session.organization_id, undefined, {
      surface: 'server-component',
    });
    if (!target.success) return null;
  }
  redirect(href);
}
