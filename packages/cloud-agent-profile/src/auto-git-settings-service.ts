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
  autoPush: z.boolean(),
  autoBranch: z.boolean(),
});
export type AutoGitSettings = z.infer<typeof autoGitSettingsSchema>;

export const DEFAULT_AUTO_GIT_SETTINGS: AutoGitSettings = {
  autoCommit: true,
  autoPush: true,
  autoBranch: true,
};

export async function getAutoGitSettings(
  db: ProfileDatabase,
  userId: string
): Promise<AutoGitSettings> {
  const [row] = await db
    .select({
      autoCommit: cloud_agent_user_settings.auto_commit,
      autoPush: cloud_agent_user_settings.auto_push,
      autoBranch: cloud_agent_user_settings.auto_branch,
    })
    .from(cloud_agent_user_settings)
    .where(eq(cloud_agent_user_settings.kilo_user_id, userId))
    .limit(1);
  return {
    autoCommit: row?.autoCommit ?? DEFAULT_AUTO_GIT_SETTINGS.autoCommit,
    autoPush: row?.autoPush ?? DEFAULT_AUTO_GIT_SETTINGS.autoPush,
    autoBranch: row?.autoBranch ?? DEFAULT_AUTO_GIT_SETTINGS.autoBranch,
  };
}

export async function setAutoGitSettings(
  db: ProfileDatabase,
  userId: string,
  settings: AutoGitSettings
): Promise<void> {
  const values = {
    auto_commit: settings.autoCommit,
    auto_push: settings.autoPush,
    auto_branch: settings.autoBranch,
  };
  await db
    .insert(cloud_agent_user_settings)
    .values({ kilo_user_id: userId, ...values })
    .onConflictDoUpdate({
      target: cloud_agent_user_settings.kilo_user_id,
      set: values,
    });
}
