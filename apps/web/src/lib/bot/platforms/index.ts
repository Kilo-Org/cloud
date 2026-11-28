import { getGitHubAdapter } from '@/lib/bot/github-adapter';
import { getLinearAdapter } from '@/lib/bot/linear-adapter';
import { getSlackAdapter } from '@/lib/bot/slack-adapter';
import { createBotPlatformRegistry } from '@/lib/bot/platforms/registry';

export const botPlatforms = createBotPlatformRegistry({
  getSlackAdapter,
  getGitHubAdapter,
  getLinearAdapter,
});

export type { BotPlatformRegistry } from '@/lib/bot/platforms/registry';
export type { BotPlatform, RequesterInfo } from '@/lib/bot/platforms/types';
