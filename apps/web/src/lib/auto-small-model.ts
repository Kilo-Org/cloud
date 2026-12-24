import 'server-only';

import { isVirtualAutoModelId, type OwnerType } from '@kilocode/auto-routing-contracts';
import { user_model_preferences, type User } from '@kilocode/db/schema';
import {
  getOrganizationAutoSmallModel,
  getUserAutoSmallModel,
} from '@kilocode/web-shared/lib/ai-gateway/auto-small-model-override';
import { getPersonalModelList } from '@kilocode/web-shared/lib/ai-gateway/handlers/models';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { getAvailableModelsForOrganization } from '@kilocode/web-shared/lib/organizations/organization-models';
import { mutateOrganizationSettings } from '@kilocode/web-shared/lib/organizations/organizations';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';

type Owner = { ownerType: OwnerType; ownerId: string };

/** Reads the primary, so the settings screen shows a change that was just saved. */
export async function getConfiguredAutoSmallModel(owner: Owner): Promise<string | null> {
  return owner.ownerType === 'org'
    ? getOrganizationAutoSmallModel(owner.ownerId, db)
    : getUserAutoSmallModel(owner.ownerId, db);
}

/**
 * The same catalogs the pickers and custom router pools use. A `~latest` alias is a catalog entry
 * like any other: it is stored as chosen and resolved on each request.
 */
async function assertUsableModel(owner: Owner, model: string): Promise<void> {
  if (isVirtualAutoModelId(model)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Choose a specific model, not an Auto model or custom router.',
    });
  }
  const catalog =
    owner.ownerType === 'org'
      ? // The setting applies to every member, so it resolves against the organization's own policy.
        await getAvailableModelsForOrganization(
          owner.ownerId,
          { type: 'defaultAccess' },
          'member',
          { countryCode: null, includeEnkrypt: false }
        )
      : await getPersonalModelList({ user: { id: owner.ownerId }, countryCode: null, fromDb: db });
  if (!catalog.data.some(candidate => candidate.id === model)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        owner.ownerType === 'org'
          ? 'This model does not exist or is not allowed for the organization.'
          : 'This model does not exist or is not available to you.',
    });
  }
}

/** Saves the kilo-auto/small model, or restores the default with null. */
export async function setAutoSmallModel(
  owner: Owner,
  model: string | null,
  actor: Pick<User, 'id' | 'google_user_email' | 'google_user_name'>
): Promise<void> {
  if (model !== null) await assertUsableModel(owner, model);

  if (owner.ownerType === 'user') {
    await db
      .insert(user_model_preferences)
      .values({ user_id: owner.ownerId, auto_small_model: model })
      .onConflictDoUpdate({
        target: user_model_preferences.user_id,
        set: { auto_small_model: model, updated_at: sql`now()` },
      });
    return;
  }

  await db.transaction(async tx => {
    let changed = false;
    await mutateOrganizationSettings(
      owner.ownerId,
      ({ settings }) => {
        if ((settings.auto_small_model ?? null) === model) return settings;
        changed = true;
        return { ...settings, auto_small_model: model ?? undefined };
      },
      tx
    );
    if (!changed) return;
    await createAuditLog({
      action: 'organization.settings.change',
      actor_email: actor.google_user_email,
      actor_id: actor.id,
      actor_name: actor.google_user_name,
      message: model
        ? `Set the Auto Small model to ${model}.`
        : 'Reset the Auto Small model to the default.',
      organization_id: owner.ownerId,
      tx,
    });
  });
  invalidateOrganizationEntitlementCache(owner.ownerId);
}
