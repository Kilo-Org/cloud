import 'server-only';

import {
  ORGANIZATION_MEMBER_JOINED_EVENT,
  type AnalyticsEventMap,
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
  const properties: AnalyticsEventMap[typeof ORGANIZATION_MEMBER_JOINED_EVENT] = { role };
  try {
    posthogClient.capture({
      distinctId,
      event: ORGANIZATION_MEMBER_JOINED_EVENT,
      properties,
    });
  } catch {
    // Best-effort: an analytics failure must never fail accept-invite.
  }
}
