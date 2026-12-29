'use server';

import { TRPCError } from '@trpc/server';
import {
  canManageOrganization,
  canonicalOrganizationIdSchema,
  normalizeOrganizationId,
} from '@kilocode/app-shared/organizations';
import type { User } from '@kilocode/db/schema';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { loadAppShellOrganization } from '@/lib/app-shell/guards';
import { readActiveAppShellSession } from '@/lib/app-shell/session';
import {
  createOrganizationServiceAccount,
  deleteOrganizationServiceAccount,
  listOrganizationServiceAccounts,
  ServiceAccountLimitReachedError,
  ServiceAccountNotFoundError,
  setOrganizationServiceAccountStatus,
  updateOrganizationServiceAccount,
} from '@/lib/service-accounts/service-account-service';
import {
  DailyLimitUsdSchema,
  MonthlyLimitUsdSchema,
  ServiceAccountDescriptionSchema,
  ServiceAccountNameSchema,
  ServiceAccountStatusSchema,
} from '@/routers/service-accounts-schemas';
import * as z from 'zod';

const OrganizationIdInput = z.object({
  organizationId: canonicalOrganizationIdSchema,
});

const CreateServiceAccountInput = OrganizationIdInput.extend({
  name: ServiceAccountNameSchema,
  description: ServiceAccountDescriptionSchema,
  dailyLimitUsd: DailyLimitUsdSchema,
  monthlyLimitUsd: MonthlyLimitUsdSchema,
});

const UpdateServiceAccountInput = OrganizationIdInput.extend({
  serviceAccountId: z.uuid(),
  name: ServiceAccountNameSchema.optional(),
  description: ServiceAccountDescriptionSchema,
  dailyLimitUsd: DailyLimitUsdSchema,
  monthlyLimitUsd: MonthlyLimitUsdSchema,
});

const SetServiceAccountStatusInput = OrganizationIdInput.extend({
  serviceAccountId: z.uuid(),
  status: ServiceAccountStatusSchema,
});

const DeleteServiceAccountInput = OrganizationIdInput.extend({
  serviceAccountId: z.uuid(),
});

type ShellServiceAccountContext = {
  user: User;
  organizationId: string;
  role: OrganizationRole;
};

type ShellServiceAccountResult =
  | { ok: true; context: ShellServiceAccountContext }
  | { ok: false; error: string };

async function authorizeServiceAccountManager(
  rawOrganizationId: string
): Promise<ShellServiceAccountResult> {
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

  if (!canManageOrganization(access.role)) {
    return {
      ok: false,
      error: 'Only organization owners and admins can manage service accounts.',
    };
  }

  return {
    ok: true,
    context: {
      user: active.user,
      organizationId: normalizeOrganizationId(access.organization.id),
      role: access.role,
    },
  };
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ServiceAccountNotFoundError) return 'Service account not found.';
  if (error instanceof ServiceAccountLimitReachedError) return error.message;
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

export async function loadOrganizationServiceAccounts(input: { organizationId: string }) {
  const parsed = OrganizationIdInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: 'Invalid organization ID.' };
  }

  const auth = await authorizeServiceAccountManager(parsed.data.organizationId);
  if (!auth.ok) return auth;

  try {
    const accounts = await listOrganizationServiceAccounts(auth.context.organizationId);
    return { ok: true as const, accounts };
  } catch (error) {
    return {
      ok: false as const,
      error: errorMessage(error, 'Could not load service accounts. Try again.'),
    };
  }
}

export async function createOrganizationServiceAccountAction(input: {
  organizationId: string;
  name: string;
  description?: string | null;
  dailyLimitUsd?: number | null;
  monthlyLimitUsd?: number | null;
}) {
  const parsed = CreateServiceAccountInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: 'Enter a valid service account name and limits.' };
  }

  const auth = await authorizeServiceAccountManager(parsed.data.organizationId);
  if (!auth.ok) return auth;

  try {
    await createOrganizationServiceAccount({
      organizationId: auth.context.organizationId,
      name: parsed.data.name,
      description: parsed.data.description,
      createdByUserId: auth.context.user.id,
      dailyLimitUsd: parsed.data.dailyLimitUsd,
      monthlyLimitUsd: parsed.data.monthlyLimitUsd,
    });
    return { ok: true as const };
  } catch (error) {
    return {
      ok: false as const,
      error: errorMessage(error, 'Could not create the service account. Try again.'),
    };
  }
}

export async function updateOrganizationServiceAccountAction(input: {
  organizationId: string;
  serviceAccountId: string;
  name?: string;
  description?: string | null;
  dailyLimitUsd?: number | null;
  monthlyLimitUsd?: number | null;
}) {
  const parsed = UpdateServiceAccountInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: 'Enter valid service account changes.' };
  }

  const auth = await authorizeServiceAccountManager(parsed.data.organizationId);
  if (!auth.ok) return auth;

  try {
    await updateOrganizationServiceAccount({
      organizationId: auth.context.organizationId,
      serviceAccountId: parsed.data.serviceAccountId,
      name: parsed.data.name,
      description: parsed.data.description,
      dailyLimitUsd: parsed.data.dailyLimitUsd,
      monthlyLimitUsd: parsed.data.monthlyLimitUsd,
    });
    return { ok: true as const };
  } catch (error) {
    return {
      ok: false as const,
      error: errorMessage(error, 'Could not update the service account. Try again.'),
    };
  }
}

export async function setOrganizationServiceAccountStatusAction(input: {
  organizationId: string;
  serviceAccountId: string;
  status: 'active' | 'suspended';
}) {
  const parsed = SetServiceAccountStatusInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: 'Invalid service account status.' };
  }

  const auth = await authorizeServiceAccountManager(parsed.data.organizationId);
  if (!auth.ok) return auth;

  try {
    await setOrganizationServiceAccountStatus({
      organizationId: auth.context.organizationId,
      serviceAccountId: parsed.data.serviceAccountId,
      status: parsed.data.status,
    });
    return { ok: true as const };
  } catch (error) {
    return {
      ok: false as const,
      error: errorMessage(error, 'Could not change the service account status. Try again.'),
    };
  }
}

export async function deleteOrganizationServiceAccountAction(input: {
  organizationId: string;
  serviceAccountId: string;
}) {
  const parsed = DeleteServiceAccountInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: 'Invalid service account.' };
  }

  const auth = await authorizeServiceAccountManager(parsed.data.organizationId);
  if (!auth.ok) return auth;

  try {
    await deleteOrganizationServiceAccount({
      organizationId: auth.context.organizationId,
      serviceAccountId: parsed.data.serviceAccountId,
    });
    return { ok: true as const };
  } catch (error) {
    return {
      ok: false as const,
      error: errorMessage(error, 'Could not delete the service account. Try again.'),
    };
  }
}
