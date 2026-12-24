import { captureException } from '@sentry/nextjs';
import { organizations, user_model_preferences } from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { readDb, type db } from '@kilocode/web-shared/lib/drizzle';

export type AutoSmallModelContext = {
  /** Null for a principal that is not a person, such as an organization bot key. */
  userId: string | null;
  organizationId: string | null;
};

export async function getOrganizationAutoSmallModel(
  organizationId: string,
  fromDb: typeof db
): Promise<string | null> {
  const [row] = await fromDb
    .select({ model: sql<string | null>`${organizations.settings}->>'auto_small_model'` })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return row?.model ?? null;
}

export async function getUserAutoSmallModel(
  userId: string,
  fromDb: typeof db
): Promise<string | null> {
  const [row] = await fromDb
    .select({ model: user_model_preferences.auto_small_model })
    .from(user_model_preferences)
    .where(eq(user_model_preferences.user_id, userId))
    .limit(1);
  return row?.model ?? null;
}

/**
 * The model that replaces the default kilo-auto/small list: the request organization's, then the
 * user's, like the platform routing mode. See `docs/auto-routing-settings-inheritance.md`.
 */
export async function getAutoSmallModelOverride({
  userId,
  organizationId,
}: AutoSmallModelContext): Promise<string | null> {
  const [organizationModel, userModel] = await Promise.all([
    organizationId ? getOrganizationAutoSmallModel(organizationId, readDb) : null,
    userId ? getUserAutoSmallModel(userId, readDb) : null,
  ]);
  return organizationModel ?? userModel;
}

/** For listings, which still serve when the lookup fails. `null` override means the default list. */
export async function getAutoSmallModelOverrideForCatalog(
  context: AutoSmallModelContext
): Promise<{ override: string | null; lookupSucceeded: boolean }> {
  try {
    return { override: await getAutoSmallModelOverride(context), lookupSucceeded: true };
  } catch (error) {
    captureException(error, { tags: { source: 'auto_small_model_override_catalog' } });
    return { override: null, lookupSucceeded: false };
  }
}
