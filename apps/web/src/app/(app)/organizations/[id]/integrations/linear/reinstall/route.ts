import type { NextRequest } from 'next/server';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { handleOrganizationPlatformOAuthConnect } from '@/lib/integrations/oauth/routes';

type RouteContext = {
  params: Promise<{ id: string }>;
};

export function GET(request: NextRequest, context: RouteContext) {
  // The shared connect handler calls ensureMemberOrganizationAccess(user, organizationId)
  // plus SSO and subscription checks before minting OAuth state.
  return handleOrganizationPlatformOAuthConnect(request, PLATFORM.LINEAR, context);
}
