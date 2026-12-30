import {
  AutoRoutingModeResponseSchema,
  type AutoRoutingModeResponse,
  type CustomRouterListResponse,
} from '@kilocode/auto-routing-contracts';
import {
  canManageOrganizationBilling,
  normalizeOrganizationId,
} from '@kilocode/app-shared/organizations';
import type { User } from '@kilocode/db/schema';
import { getAutoRoutingMode } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationAccessContext } from '@kilocode/web-shared/routers/organizations/utils';
import {
  listCustomRoutersCore,
  type CustomRouterRequestContext,
} from '@/lib/auto-routing-custom-routers';

export type VerifiedAutoRoutingOrganizationContext = {
  user: User;
  organizationId: string;
  role: OrganizationRole;
  requestHeaders: Headers;
};

export type LoadOrganizationAutoRoutingResult =
  | {
      ok: true;
      mode: AutoRoutingModeResponse;
      routers: CustomRouterListResponse;
      canEdit: boolean;
    }
  | { ok: false; error: string };

export function customRouterContext(
  context: VerifiedAutoRoutingOrganizationContext,
  canEdit: boolean
): CustomRouterRequestContext {
  const access: OrganizationAccessContext = {
    user: context.user,
    headersList: context.requestHeaders,
  };
  const organizationId = normalizeOrganizationId(context.organizationId);
  return {
    user: context.user,
    organization: { id: organizationId, canEdit, access },
    headers: context.requestHeaders,
    bearerFamily: 'legacy',
    verifiedOrganizationId: organizationId,
  };
}

export function parseModeResult(result: {
  status: number;
  body: unknown;
}): AutoRoutingModeResponse {
  if (result.status >= 400) {
    const message =
      typeof result.body === 'object' &&
      result.body !== null &&
      'error' in result.body &&
      typeof result.body.error === 'string'
        ? result.body.error
        : 'Auto-routing mode request failed';
    throw new Error(message);
  }
  return AutoRoutingModeResponseSchema.parse(result.body);
}

export function organizationRouters(routers: CustomRouterListResponse): CustomRouterListResponse {
  return { ...routers, routers: routers.routers.filter(router => router.scope === 'org') };
}

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

export async function loadOrganizationAutoRoutingForContext(
  context: VerifiedAutoRoutingOrganizationContext
): Promise<LoadOrganizationAutoRoutingResult> {
  const organizationId = normalizeOrganizationId(context.organizationId);
  const canEdit = canManageOrganizationBilling(context.role);
  try {
    const [modeResult, routers] = await Promise.all([
      getAutoRoutingMode({ ownerType: 'org', ownerId: organizationId }),
      listCustomRoutersCore(customRouterContext(context, canEdit)),
    ]);
    return {
      ok: true as const,
      mode: parseModeResult(modeResult),
      routers: organizationRouters(routers),
      canEdit,
    };
  } catch (error) {
    return {
      ok: false as const,
      error: errorMessage(error, 'Could not load Auto routing settings. Try again.'),
    };
  }
}
