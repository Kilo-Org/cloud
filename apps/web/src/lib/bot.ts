import { Chat, type Message, type StateAdapter, type Thread } from 'chat';
import type { GitHubAdapter } from '@chat-adapter/github';
import type { LinearAdapter } from '@chat-adapter/linear';
import type { SlackAdapter } from '@chat-adapter/slack';
import { captureException } from '@sentry/nextjs';
import { resolveKiloUserId, unlinkKiloUser } from '@/lib/bot-identity';
import {
  canKiloUserAccessPlatformIntegration,
  getPlatformIntegration,
} from '@/lib/bot/platform-helpers';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { processLinkedMessage } from '@/lib/bot/run';
import { getChatState } from '@/lib/bot/state';
import { getGitHubAdapter } from '@/lib/bot/github-adapter';
import { getLinearAdapter } from '@/lib/bot/linear-adapter';
import { getSlackAdapter } from '@/lib/bot/slack-adapter';
import { botPlatforms } from '@/lib/bot/platforms';
import { createLinearWebhookHandler } from '@/lib/bot/platforms/linear-webhook';
import { createSlackWebhookHandler } from '@/lib/bot/platforms/slack-webhook';

export type KiloBot = Chat<{
  github: GitHubAdapter;
  slack: SlackAdapter;
  linear: LinearAdapter;
}>;

function createKiloBot(
  slackAdapter: SlackAdapter,
  githubAdapter: GitHubAdapter,
  linearAdapter: LinearAdapter,
  chatState: StateAdapter
): KiloBot {
  const chatBot = new Chat({
    userName: process.env.NODE_ENV === 'production' ? 'Kilo' : 'Henk',
    adapters: {
      github: githubAdapter,
      slack: slackAdapter,
      linear: linearAdapter,
    },
    state: chatState,
    logger: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
  });

  chatBot.webhooks.slack = createSlackWebhookHandler(chatBot, slackAdapter);
  chatBot.webhooks.linear = createLinearWebhookHandler(chatBot, linearAdapter);

  chatBot.onNewMention(async function handleIncomingMessage(
    thread: Thread,
    message: Message
  ): Promise<void> {
    const botPlatform = botPlatforms.requireByAdapter(thread.adapter);
    const identity = await botPlatform.getIdentity({ thread, message });
    const [platformIntegration, kiloUserId] = await Promise.all([
      getPlatformIntegration(identity),
      resolveKiloUserId(chatBot.getState(), identity),
    ]);

    if (!platformIntegration) {
      captureException(new Error('No active platform integration found'), {
        extra: { platform: identity.platform, teamId: identity.teamId },
      });
      return;
    }

    if (!botPlatform.isEnabledForBot(platformIntegration)) {
      return;
    }

    if (!(await botPlatform.canHandleMessage({ thread, message, platformIntegration }))) {
      return;
    }

    if (!kiloUserId) {
      await botPlatform.promptLinkAccount({
        thread,
        message,
        identity,
        platformIntegration,
        state: chatBot.getState(),
      });
      return;
    }

    const user = await findUserById(kiloUserId);

    if (!user) {
      await unlinkKiloUser(chatBot.getState(), identity);
      await botPlatform.promptLinkAccount({
        thread,
        message,
        identity,
        platformIntegration,
        state: chatBot.getState(),
      });
      return;
    }

    if (!(await canKiloUserAccessPlatformIntegration(platformIntegration, user.id))) {
      await unlinkKiloUser(chatBot.getState(), identity);
      await botPlatform.promptLinkAccount({
        thread,
        message,
        identity,
        platformIntegration,
        state: chatBot.getState(),
      });
      return;
    }

    try {
      await processLinkedMessage({ thread, message, platformIntegration, user });
    } catch (error) {
      console.error('[Bot] Unhandled error in message handler:', error);
      await thread.post({ markdown: 'Sorry, something went wrong while processing your message.' });
    }
  });

  chatBot.onAction(async event => {
    await botPlatforms.getByAdapter(event.adapter)?.handleAction?.(event);
  });

  chatBot.onAssistantThreadStarted(async event => {
    await botPlatforms.getByAdapter(event.adapter)?.handleAssistantThreadStarted?.(event);
  });

  chatBot.onMemberJoinedChannel(async event => {
    await botPlatforms.getByAdapter(event.adapter)?.handleMemberJoinedChannel?.(event);
  });

  chatBot.onAppHomeOpened(async event => {
    await botPlatforms.getByAdapter(event.adapter)?.handleAppHomeOpened?.(event);
  });

  return chatBot;
}

let latest: {
  slackAdapter: SlackAdapter;
  githubAdapter: GitHubAdapter;
  linearAdapter: LinearAdapter;
  chatState: StateAdapter;
  bot: KiloBot;
} | null = null;

/**
 * The process's bot, built on first use from the adapters for this request's secrets. Each
 * adapter getter returns the same instance while its secrets stay the same, so the bot is rebuilt
 * only after a rotation.
 */
export async function getBot(): Promise<KiloBot> {
  const [slackAdapter, githubAdapter, linearAdapter, chatState] = await Promise.all([
    getSlackAdapter(),
    getGitHubAdapter(),
    getLinearAdapter(),
    getChatState(),
  ]);
  if (
    latest === null ||
    latest.slackAdapter !== slackAdapter ||
    latest.githubAdapter !== githubAdapter ||
    latest.linearAdapter !== linearAdapter ||
    latest.chatState !== chatState
  ) {
    const bot = createKiloBot(slackAdapter, githubAdapter, linearAdapter, chatState);
    // Synchronous and idempotent; required for ThreadImpl.fromJSON deserialization, so it runs
    // once per built bot rather than on every request.
    bot.registerSingleton();
    latest = { slackAdapter, githubAdapter, linearAdapter, chatState, bot };
  }
  return latest.bot;
}
