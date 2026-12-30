'use server';

import { headers } from 'next/headers';
import { AutoRoutingModeSchema, type AutoRoutingMode } from '@kilocode/auto-routing-contracts';
import {
  ORGANIZATION_BILLING_ROLES,
  canManageOrganizationBilling,
  canonicalOrganizationIdSchema,
  normalizeOrganizationId,
} from '@kilocode/app-shared/organizations';
import {
  addAdminAuditMetadata,
  adminActionContextFromHeaders,
  runElevatedOrganizationWrite,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { updateAutoRoutingMode } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import {
  APP_SHELL_ORGANIZATION_AUTH_FAILURE_COPY,
  authorizeAppShellOrganization,
} from '@/lib/app-shell/guards';
import { deleteCustomRouterCore, listCustomRoutersCore } from '@/lib/auto-routing-custom-routers';
import {
  customRouterContext,
  errorMessage,
  loadOrganizationAutoRoutingForContext,
  organizationRouters,
  parseModeResult,
  type VerifiedAutoRoutingOrganizationContext,
} from './auto-routing-loader';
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

type ShellOrganizationContext = VerifiedAutoRoutingOrganizationContext;

type ShellOrganizationResult =
  | { ok: true; context: ShellOrganizationContext }
  | { ok: false; error: string };

async function authorizeOrganization(rawOrganizationId: string): Promise<ShellOrganizationResult> {
  const parsedOrganizationId = canonicalOrganizationIdSchema.safeParse(rawOrganizationId);
  if (!parsedOrganizationId.success) {
    return { ok: false, error: 'Invalid organization ID.' };
  }

  const authorization = await authorizeAppShellOrganization(parsedOrganizationId.data);
  if (!authorization.ok) {
    return {
      ok: false,
      error:
        authorization.reason === 'not_member'
          ? 'You are not a member of this organization.'
          : APP_SHELL_ORGANIZATION_AUTH_FAILURE_COPY[authorization.reason].description,
    };
  }

  return {
    ok: true,
    context: {
      user: authorization.active.user,
      organizationId: normalizeOrganizationId(authorization.access.organization.id),
      role: authorization.access.role,
      requestHeaders: new Headers(await headers()),
    },
  };
}

export async function loadOrganizationAutoRouting(input: { organizationId: string }) {
  const parsed = OrganizationIdInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: 'Invalid organization ID.' };
  }

  const auth = await authorizeOrganization(parsed.data.organizationId);
  if (!auth.ok) return auth;

  return loadOrganizationAutoRoutingForContext(auth.context);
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
