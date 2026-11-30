import type { GitHubAdapter } from '@chat-adapter/github';
import type { LinearAdapter } from '@chat-adapter/linear';
import type { SlackAdapter } from '@chat-adapter/slack';
import { getGitHubAdapter } from '@/lib/bot/github-adapter';
import { getLinearAdapter } from '@/lib/bot/linear-adapter';
import { getSlackAdapter } from '@/lib/bot/slack-adapter';
import { createBotPlatformRegistry, type BotPlatformRegistry } from '@/lib/bot/platforms/registry';

export type BotPlatformAdapters = {
  githubAdapter: GitHubAdapter;
  linearAdapter: LinearAdapter;
  slackAdapter: SlackAdapter;
  platforms: BotPlatformRegistry;
};

let cached: BotPlatformAdapters | undefined;

export async function getBotPlatformAdapters(): Promise<BotPlatformAdapters> {
  const [githubAdapter, linearAdapter, slackAdapter] = await Promise.all([
    getGitHubAdapter(),
    getLinearAdapter(),
    getSlackAdapter(),
  ]);
  if (
    cached?.githubAdapter === githubAdapter &&
    cached.linearAdapter === linearAdapter &&
    cached.slackAdapter === slackAdapter
  ) {
    return cached;
  }
  const adapters = { githubAdapter, linearAdapter, slackAdapter };
  cached = { ...adapters, platforms: createBotPlatformRegistry(adapters) };
  return cached;
}

export async function getBotPlatforms(): Promise<BotPlatformRegistry> {
  return (await getBotPlatformAdapters()).platforms;
}

export type { BotPlatformRegistry } from '@/lib/bot/platforms/registry';
export type { BotPlatform, RequesterInfo } from '@/lib/bot/platforms/types';
