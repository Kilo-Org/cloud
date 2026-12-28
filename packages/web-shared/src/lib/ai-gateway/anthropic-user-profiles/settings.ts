import { ai_gateway_config } from '@kilocode/db/schema';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import {
  DEFAULT_ANTHROPIC_USER_PROFILES_SETTINGS,
  GatewayAnthropicUserProfilesConfigSchema,
  type AnthropicUserProfilesSettings,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import { readDb, type db } from '@kilocode/web-shared/lib/drizzle';
import { selectGatewayConfigRow } from '@kilocode/web-shared/lib/ai-gateway/select-gateway-config-row';

export async function readAnthropicUserProfilesSettings(
  fromDb: typeof db
): Promise<AnthropicUserProfilesSettings> {
  const config = await selectGatewayConfigRow(fromDb, ai_gateway_config.config);
  if (config === undefined) return DEFAULT_ANTHROPIC_USER_PROFILES_SETTINGS;
  return GatewayAnthropicUserProfilesConfigSchema.parse(config).anthropic_user_profiles;
}

/** The Anthropic user profile settings for the gateway hot path, cached for one minute. */
export const getRuntimeAnthropicUserProfilesSettings =
  createCachedFetch<AnthropicUserProfilesSettings>(
    () => readAnthropicUserProfilesSettings(readDb),
    60_000,
    DEFAULT_ANTHROPIC_USER_PROFILES_SETTINGS,
    { name: 'runtimeAnthropicUserProfilesSettings' }
  );
