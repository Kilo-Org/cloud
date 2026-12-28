'use server';

import { headers } from 'next/headers';
import { TRPCError } from '@trpc/server';
import {
  AutoRoutingModeResponseSchema,
  AutoRoutingModeSchema,
  type AutoRoutingMode,
  type AutoRoutingModeResponse,
  type CustomRouterListResponse,
} from '@kilocode/auto-routing-contracts';
import {
  ORGANIZATION_BILLING_ROLES,
  canManageOrganizationBilling,
  canonicalOrganizationIdSchema,
  normalizeOrganizationId,
} from '@kilocode/app-shared/organizations';
import type { User } from '@kilocode/db/schema';
import {
  addAdminAuditMetadata,
  adminActionContextFromHeaders,
  runElevatedOrganizationWrite,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  getAutoRoutingMode,
  updateAutoRoutingMode,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import type { OrganizationAccessContext } from '@kilocode/web-shared/routers/organizations/utils';
import { loadAppShellOrganization } from '@/lib/app-shell/guards';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import {
  deleteCustomRouterCore,
  listCustomRoutersCore,
  type CustomRouterRequestContext,
} from '@/lib/auto-routing-custom-routers';
import * as z from 'zod';

const OrganizationIdInput = z.object({
  organizationId: canonicalOrganizationIdSchema,
});

const UpdateAutoRoutingModeInput = z.object({
  organizationId: canonicalOrganizationIdSchema,
  mode: AutoRoutingModeSchema.nullable(),
});

const DeleteCustomRouterInput = z.object({
  organizationId: canonicalOrganizationIdSchema,
  slug: z.string().min(1),
});

type ShellOrganizationContext = {
  user: User;
  organizationId: string;
  role: OrganizationRole;
  requestHeaders: Headers;
};

type ShellOrganizationResult =
  | { ok: true; context: ShellOrganizationContext }
  | { ok: false; error: string };

async function authorizeOrganization(rawOrganizationId: string): Promise<ShellOrganizationResult> {
  const parsedOrganizationId = canonicalOrganizationIdSchema.safeParse(rawOrganizationId);
  if (!parsedOrganizationId.success) {
    return { ok: false, error: 'Invalid organization ID.' };
  }

  const active = await readActiveAppShellSession();
  if (!active) {
    return {
      ok: false,
      error: "This page's session has ended. Close this window and start again from the Kilo App.",
    };
  }

  const access = await loadAppShellOrganization(active.user, parsedOrganizationId.data);
  if (!access) {
    return { ok: false, error: 'You are not a member of this organization.' };
  }

  try {
    await assertOrganizationSso(
      { browserSso: active.browserSso ?? {} },
      access.organization.id.toLowerCase()
    );
  } catch (error) {
    const requiresSso = error instanceof TRPCError && error.code === 'FORBIDDEN';
    return {
      ok: false,
      error: requiresSso
        ? 'This organization requires SSO sign-in. Close this window and start again from the Kilo App.'
        : 'The organization sign-in requirement could not be verified. Close this window and try again from the Kilo App.',
    };
  }

  return {
    ok: true,
    context: {
      user: active.user,
      organizationId: normalizeOrganizationId(access.organization.id),
      role: access.role,
      requestHeaders: new Headers(await headers()),
    },
  };
}

function customRouterContext(
  context: ShellOrganizationContext,
  canEdit: boolean
): CustomRouterRequestContext {
  const access: OrganizationAccessContext = {
    user: context.user,
    headersList: context.requestHeaders,
  };
  return {
    user: context.user,
    organization: { id: context.organizationId, canEdit, access },
    headers: context.requestHeaders,
    bearerFamily: 'legacy',
    verifiedOrganizationId: null,
  };
}

function parseModeResult(result: { status: number; body: unknown }): AutoRoutingModeResponse {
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

function organizationRouters(routers: CustomRouterListResponse): CustomRouterListResponse {
  return { ...routers, routers: routers.routers.filter(router => router.scope === 'org') };
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

export async function loadOrganizationAutoRouting(input: { organizationId: string }) {
  const parsed = OrganizationIdInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: 'Invalid organization ID.' };
  }

  const auth = await authorizeOrganization(parsed.data.organizationId);
  if (!auth.ok) return auth;

  const { context } = auth;
  const canEdit = canManageOrganizationBilling(context.role);
  try {
    const [modeResult, routers] = await Promise.all([
      getAutoRoutingMode({ ownerType: 'org', ownerId: context.organizationId }),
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

export async function refreshOrganizationCustomRouters(input: { organizationId: string }) {
  const parsed = OrganizationIdInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: 'Invalid organization ID.' };
  }

  const auth = await authorizeOrganization(parsed.data.organizationId);
  if (!auth.ok) return auth;

  const { context } = auth;
  const canEdit = canManageOrganizationBilling(context.role);
  try {
    const routers = await listCustomRoutersCore(customRouterContext(context, canEdit));
    return { ok: true as const, routers: organizationRouters(routers), canEdit };
  } catch (error) {
    return {
      ok: false as const,
      error: errorMessage(error, 'Could not refresh custom routers. Try again.'),
    };
  }
}

export async function updateOrganizationAutoRoutingMode(input: {
  organizationId: string;
  mode: AutoRoutingMode | null;
}) {
  const parsed = UpdateAutoRoutingModeInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: 'Invalid routing mode.' };
  }

  const auth = await authorizeOrganization(parsed.data.organizationId);
  if (!auth.ok) return auth;

  const { context } = auth;
  if (!canManageOrganizationBilling(context.role)) {
    return {
      ok: false as const,
      error: 'Only organization owners, admins, and billing managers can change this mode.',
    };
  }

  try {
    await requireActiveSubscriptionOrTrial(context.organizationId);
    const mode = await runElevatedOrganizationWrite(
      adminActionContextFromHeaders(context.user, context.requestHeaders),
      {
        organizationId: context.organizationId,
        requiredRoles: ORGANIZATION_BILLING_ROLES,
        action: 'organization.auto_routing_mode.set',
        message: 'Set the auto-routing mode',
      },
      async () => {
        addAdminAuditMetadata({ mode: parsed.data.mode });
        return parseModeResult(
          await updateAutoRoutingMode({
            ownerType: 'org',
            ownerId: context.organizationId,
            mode: parsed.data.mode,
          })
        );
      }
    );
    return { ok: true as const, mode };
  } catch (error) {
    return {
      ok: false as const,
      error: errorMessage(error, 'Could not save the routing mode. Try again.'),
    };
  }
}

export async function deleteOrganizationCustomRouter(input: {
  organizationId: string;
  slug: string;
}) {
  const parsed = DeleteCustomRouterInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: 'Invalid custom router.' };
  }

  const auth = await authorizeOrganization(parsed.data.organizationId);
  if (!auth.ok) return auth;

  const { context } = auth;
  if (!canManageOrganizationBilling(context.role)) {
    return {
      ok: false as const,
      error:
        'Only organization owners, admins, and billing managers can delete organization routers.',
    };
  }

  try {
    await deleteCustomRouterCore(customRouterContext(context, true), {
      scope: 'org',
      slug: parsed.data.slug,
    });
    return { ok: true as const };
  } catch (error) {
    return {
      ok: false as const,
      error: errorMessage(error, 'Could not delete the custom router. Try again.'),
    };
  }
}
