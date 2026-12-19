import { cloud_agent_user_settings } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import type { ProfileDatabase } from './types';
import { BuiltinAgentSettingsSchema, type BuiltinAgentSettings } from './builtin-agents';
import { ModelContextLimitsSchema, type ModelContextLimits } from './model-context-limits';
import { parseWebSearchPreference, type WebSearchPreference } from './web-search-settings-service';
import { parseAutoGitSettings, type AutoGitSettings } from './auto-git-settings-service';

/**
 * Every personal Cloud Agent preference stored on `cloud_agent_user_settings`,
 * read together so a session create hits the row once instead of once per
 * setting. Each stored column degrades independently when its payload fails
 * validation, so one bad value never discards its valid siblings.
 */
export type CloudAgentUserSettings = {
  builtinAgents: BuiltinAgentSettings;
  modelContextLimits: ModelContextLimits;
  webSearchPreference: WebSearchPreference;
  autoGit: AutoGitSettings;
};

export async function getCloudAgentUserSettings(
  db: ProfileDatabase,
  userId: string
): Promise<CloudAgentUserSettings> {
  const [row] = await db
    .select({
      builtinAgents: cloud_agent_user_settings.builtin_agents,
      modelContextLimits: cloud_agent_user_settings.model_context_limits,
      webSearchEnabled: cloud_agent_user_settings.web_search_enabled,
      webSearchProvider: cloud_agent_user_settings.web_search_provider,
      autoCommit: cloud_agent_user_settings.auto_commit,
      autoBranch: cloud_agent_user_settings.auto_branch,
    })
    .from(cloud_agent_user_settings)
    .where(eq(cloud_agent_user_settings.kilo_user_id, userId))
    .limit(1);
  const builtinParsed = BuiltinAgentSettingsSchema.safeParse(row?.builtinAgents ?? {});
  const limitsParsed = ModelContextLimitsSchema.safeParse(row?.modelContextLimits ?? {});
  return {
    builtinAgents: builtinParsed.success ? builtinParsed.data : {},
    modelContextLimits: limitsParsed.success ? limitsParsed.data : {},
    webSearchPreference: parseWebSearchPreference(
      row
        ? {
            enabled: row.webSearchEnabled,
            provider: row.webSearchProvider,
          }
        : undefined
    ),
    autoGit: parseAutoGitSettings(row),
  };
}
