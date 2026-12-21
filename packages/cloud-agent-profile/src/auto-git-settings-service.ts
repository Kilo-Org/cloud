import { cloud_agent_user_settings } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import * as z from 'zod';
import type { ProfileDatabase } from './types';

/**
 * Personal automatic git behavior for new Cloud Agent sessions. Every value is
 * on by default: a missing settings row or a missing column value reads as on.
 */
export const autoGitSettingsSchema = z.object({
  autoCommit: z.boolean(),
  autoBranch: z.boolean(),
});
export type AutoGitSettings = z.infer<typeof autoGitSettingsSchema>;

/**
 * A save carries only the settings the user changed, so a stale client cannot
 * overwrite the other setting with an old copy.
 */
export const autoGitSettingsUpdateSchema = autoGitSettingsSchema
  .partial()
  .refine(settings => settings.autoCommit !== undefined || settings.autoBranch !== undefined, {
    message: 'Set at least one automatic git setting.',
  });
export type AutoGitSettingsUpdate = z.infer<typeof autoGitSettingsUpdateSchema>;

export const DEFAULT_AUTO_GIT_SETTINGS: AutoGitSettings = {
  autoCommit: true,
  autoBranch: true,
};

export function parseAutoGitSettings(
  row: { autoCommit?: boolean | null; autoBranch?: boolean | null } | undefined
): AutoGitSettings {
  return {
    autoCommit: row?.autoCommit ?? DEFAULT_AUTO_GIT_SETTINGS.autoCommit,
    autoBranch: row?.autoBranch ?? DEFAULT_AUTO_GIT_SETTINGS.autoBranch,
  };
}

export async function getAutoGitSettings(
  db: ProfileDatabase,
  userId: string
): Promise<AutoGitSettings> {
  const [row] = await db
    .select({
      autoCommit: cloud_agent_user_settings.auto_commit,
      autoBranch: cloud_agent_user_settings.auto_branch,
    })
    .from(cloud_agent_user_settings)
    .where(eq(cloud_agent_user_settings.kilo_user_id, userId))
    .limit(1);
  return parseAutoGitSettings(row);
}

export async function setAutoGitSettings(
  db: ProfileDatabase,
  userId: string,
  settings: AutoGitSettingsUpdate
): Promise<void> {
  const values = {
    ...(settings.autoCommit === undefined ? {} : { auto_commit: settings.autoCommit }),
    ...(settings.autoBranch === undefined ? {} : { auto_branch: settings.autoBranch }),
  };
  await db
    .insert(cloud_agent_user_settings)
    .values({ kilo_user_id: userId, ...values })
    .onConflictDoUpdate({
      target: cloud_agent_user_settings.kilo_user_id,
      set: values,
    });
}
