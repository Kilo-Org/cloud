import type { NextRequest } from 'next/server';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  invalidOrganizationIdResponse,
  OrganizationIdSchema,
} from '@/lib/integrations/oauth/common';
import { handlePlatformOAuthConnect } from '@/lib/integrations/oauth/routes';

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function GET(request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  const parsedId = OrganizationIdSchema.safeParse(id);
  if (!parsedId.success) {
    return invalidOrganizationIdResponse();
  }

  return handlePlatformOAuthConnect(request, PLATFORM.LINEAR, {
    organizationId: parsedId.data,
  });
}
