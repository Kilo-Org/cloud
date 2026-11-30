import { Chat, type Message, type StateAdapter, type Thread } from 'chat';
import { captureException } from '@sentry/nextjs';
import { resolveKiloUserId, unlinkKiloUser } from '@/lib/bot-identity';
import {
  canKiloUserAccessPlatformIntegration,
  getPlatformIntegration,
} from '@/lib/bot/platform-helpers';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { processLinkedMessage } from '@/lib/bot/run';
import { createChatState } from '@/lib/bot/state';
import { getBotPlatformAdapters, type BotPlatformAdapters } from '@/lib/bot/platforms';
import { createLinearWebhookHandler } from '@/lib/bot/platforms/linear-webhook';
import { createSlackWebhookHandler } from '@/lib/bot/platforms/slack-webhook';

let chatState: StateAdapter | undefined;

function createKiloBot({
  slackAdapter,
  githubAdapter,
  linearAdapter,
  platforms: botPlatforms,
}: BotPlatformAdapters) {
  const chatBot = new Chat({
    userName: process.env.NODE_ENV === 'production' ? 'Kilo' : 'Henk',
    adapters: {
      github: githubAdapter,
      slack: slackAdapter,
      linear: linearAdapter,
    },
    state: (chatState ??= createChatState()),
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

let cached:
  | {
      adapters: BotPlatformAdapters;
      bot: ReturnType<typeof createKiloBot>;
    }
  | undefined;

export async function getBot() {
  const adapters = await getBotPlatformAdapters();
  if (cached?.adapters === adapters) return cached.bot;

  const bot = createKiloBot(adapters);
  // Thread deserialization uses Chat's singleton.
  bot.registerSingleton();
  cached = { adapters, bot };
  return bot;
}
