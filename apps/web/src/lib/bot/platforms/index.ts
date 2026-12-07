import type { Adapter } from 'chat';
import { getGitHubAdapter } from '@/lib/bot/github-adapter';
import { getLinearAdapter } from '@/lib/bot/linear-adapter';
import { getSlackAdapter } from '@/lib/bot/slack-adapter';
import { createGitHubBotPlatform } from '@/lib/bot/platforms/github';
import { createLinearBotPlatform } from '@/lib/bot/platforms/linear';
import { createSlackBotPlatform } from '@/lib/bot/platforms/slack';
import type { BotPlatform } from '@/lib/bot/platforms/types';

const platformsByAdapter = new WeakMap<Adapter, BotPlatform>();

function loadPlatform<A extends Adapter>(
  loadAdapter: () => Promise<A>,
  createPlatform: (adapter: A) => BotPlatform
) {
  let cached: { adapter: A; platform: BotPlatform } | undefined;
  return async () => {
    const adapter = await loadAdapter();
    if (cached?.adapter === adapter) return cached;
    const platform = createPlatform(adapter);
    platformsByAdapter.set(adapter, platform);
    cached = { adapter, platform };
    return cached;
  };
}

export const botPlatformLoaders = {
  github: loadPlatform(getGitHubAdapter, createGitHubBotPlatform),
  linear: loadPlatform(getLinearAdapter, createLinearBotPlatform),
  slack: loadPlatform(getSlackAdapter, createSlackBotPlatform),
};

export function requireBotPlatformName(name: string): keyof typeof botPlatformLoaders {
  if (name === 'github' || name === 'linear' || name === 'slack') return name;
  throw new Error(`PlatformNotSupported: ${name}`);
}

export async function getBotPlatform(platform: string | Adapter): Promise<BotPlatform> {
  if (typeof platform === 'string') {
    return (await botPlatformLoaders[requireBotPlatformName(platform)]()).platform;
  }

  // Keep in-flight work bound to its adapter's request-local auth context across rotation.
  const botPlatform = platformsByAdapter.get(platform);
  if (!botPlatform) throw new Error(`PlatformNotSupported: ${platform.name}`);
  return botPlatform;
}

export type { BotPlatform, RequesterInfo } from '@/lib/bot/platforms/types';
