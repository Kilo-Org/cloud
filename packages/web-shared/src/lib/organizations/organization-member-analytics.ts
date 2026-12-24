import 'server-only';

import {
  ORGANIZATION_MEMBER_JOINED_EVENT,
  captureCatalogServerEvent,
} from '@kilocode/app-shared/analytics';
import PostHogClient from '@kilocode/web-shared/lib/posthog';

import type { OrganizationRole } from './organization-types';

const posthogClient = PostHogClient();

/**
 * Best-effort server-side PostHog capture for a joined organization member.
 * `distinctId` must be the accepting user's `google_user_email` (the web
 * PostHog person key). Properties carry `role` only — never userId or email.
 */
export function captureOrganizationMemberJoined(distinctId: string, role: OrganizationRole): void {
  try {
    captureCatalogServerEvent(posthogClient, ORGANIZATION_MEMBER_JOINED_EVENT, distinctId, {
      role,
    });
  } catch {
    // Best-effort: an analytics failure must never fail accept-invite.
  }
}
