import {
  webSearchPreferenceSchema,
  type WebSearchPreference,
} from '@kilocode/app-shared/cloud-agent';
import { cloud_agent_user_settings } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import type { ProfileDatabase } from './types';

export { webSearchPreferenceSchema, type WebSearchPreference };

export function parseWebSearchPreference(
  row: { enabled?: boolean | null; provider?: string | null } | undefined
): WebSearchPreference {
  const stored = row?.enabled === false ? 'off' : (row?.provider ?? 'default');
  const parsed = webSearchPreferenceSchema.safeParse(stored);
  return parsed.success ? parsed.data : 'default';
}

export async function getWebSearchPreference(
  db: ProfileDatabase,
  userId: string
): Promise<WebSearchPreference> {
  const [row] = await db
    .select({
      enabled: cloud_agent_user_settings.web_search_enabled,
      provider: cloud_agent_user_settings.web_search_provider,
    })
    .from(cloud_agent_user_settings)
    .where(eq(cloud_agent_user_settings.kilo_user_id, userId))
    .limit(1);
  return parseWebSearchPreference(row);
}

export async function setWebSearchPreference(
  db: ProfileDatabase,
  userId: string,
  preference: WebSearchPreference
): Promise<void> {
  const settings = {
    web_search_enabled: preference !== 'off',
    web_search_provider: preference === 'off' || preference === 'default' ? null : preference,
  };
  await db
    .insert(cloud_agent_user_settings)
    .values({ kilo_user_id: userId, ...settings })
    .onConflictDoUpdate({
      target: cloud_agent_user_settings.kilo_user_id,
      set: settings,
    });
}
