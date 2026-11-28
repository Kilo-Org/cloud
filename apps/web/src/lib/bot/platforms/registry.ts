import type { GitHubAdapter } from '@chat-adapter/github';
import type { LinearAdapter } from '@chat-adapter/linear';
import type { SlackAdapter } from '@chat-adapter/slack';
import { createGitHubBotPlatform } from '@/lib/bot/platforms/github';
import { createLinearBotPlatform } from '@/lib/bot/platforms/linear';
import { createSlackBotPlatform } from '@/lib/bot/platforms/slack';
import type { BotPlatform } from '@/lib/bot/platforms/types';

export type BotPlatformRegistry = {
  get(platform: string): BotPlatform | null;
  getByAdapter(adapter: { name: string }): BotPlatform | null;
  require(platform: string): BotPlatform;
  requireByAdapter(adapter: { name: string }): BotPlatform;
};

/** Adapter getters, so building the registry reads no secret; each platform resolves per call. */
type BotPlatformRegistryParams = {
  getSlackAdapter: () => Promise<SlackAdapter>;
  getGitHubAdapter: () => Promise<GitHubAdapter>;
  getLinearAdapter: () => Promise<LinearAdapter>;
};

function createPlatformMap(platforms: BotPlatform[]): Map<string, BotPlatform> {
  return new Map(platforms.map(platform => [platform.platform, platform]));
}

export function createBotPlatformRegistry(params: BotPlatformRegistryParams): BotPlatformRegistry {
  const platformMap = createPlatformMap([
    createGitHubBotPlatform(params.getGitHubAdapter),
    createSlackBotPlatform(params.getSlackAdapter),
    createLinearBotPlatform(params.getLinearAdapter),
  ]);

  return {
    get(platform) {
      return platformMap.get(platform) ?? null;
    },
    getByAdapter(adapter) {
      return platformMap.get(adapter.name) ?? null;
    },
    require(platform) {
      const botPlatform = platformMap.get(platform);
      if (!botPlatform) throw new Error(`PlatformNotSupported: ${platform}`);
      return botPlatform;
    },
    requireByAdapter(adapter) {
      const botPlatform = platformMap.get(adapter.name);
      if (!botPlatform) throw new Error(`PlatformNotSupported: ${adapter.name}`);
      return botPlatform;
    },
  };
}
