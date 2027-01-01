import 'server-only';
import { redirect } from 'next/navigation';
import * as Sentry from '@sentry/nextjs';
import {
  loadCliSessionForPrefetch,
  type PrefetchedCliSession,
} from '@/routers/cli-sessions-v2-router';
import { sessionScopeHref } from '@/lib/cloud-agent/session-resume-target';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';

/**
 * The stream refuses a session outside the chat page's account scope, so a link
 * from another scope goes to the chat page that owns the session. It stays when
 * the user cannot open that page: the chat then shows the denial. A chat that
 * this client created and the server does not know yet also stays.
 *
 * The scope check selects only the lightweight prefetch columns and returns the
 * row directly for a same-scope session, so the bounded prefetch path reuses it
 * without a second primary-key lookup.
 */
export async function redirectToSessionScope({
  sessionId,
  userId,
  organizationId,
  anchorMessageId,
  resolvedAuth,
}: {
  sessionId: string;
  userId: string;
  organizationId: string | null;
  anchorMessageId: string | null;
  resolvedAuth?: GetAuthResponse;
}): Promise<PrefetchedCliSession | null> {
  const scope = await loadCliSessionForPrefetch(sessionId, userId).catch((error: unknown) => {
    Sentry.captureException(error);
    return null;
  });
  if (!scope) return null;
  const href = sessionScopeHref(scope, organizationId, anchorMessageId);
  if (!href) return scope;
  if (scope.organization_id) {
    const target = await getAuthorizedOrgContext(scope.organization_id, undefined, {
      surface: 'server-component',
      ...(resolvedAuth !== undefined && { resolvedAuth }),
    });
    if (!target.success) return null;
  }
  redirect(href);
}
