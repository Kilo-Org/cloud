import {
  Chat,
  Message,
  ThreadImpl,
  type Adapter,
  type SerializedThread,
  type Thread,
  type WebhookOptions,
} from 'chat';
import type { GitHubAdapter } from '@chat-adapter/github';
import type { LinearAdapter } from '@chat-adapter/linear';
import type { SlackAdapter } from '@chat-adapter/slack';
import { captureException } from '@sentry/nextjs';
import { resolveKiloUserId, unlinkKiloUser } from '@/lib/bot-identity';
import { retireBotActorLink } from '@/lib/bot-grants';
import {
  canKiloUserAccessPlatformIntegration,
  getPlatformIntegration,
  isBotUserAccountAvailable,
  startBotAccessOrganizationRoleLookup,
} from '@/lib/bot/platform-helpers';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { processLinkedMessage } from '@/lib/bot/run';
import { getBotState } from '@/lib/bot/state';
import { evictBotInferenceTokens } from '@/lib/bot/inference-authorization';
import {
  assertLinearBotLinkAuthorized,
  LinearBotLinkReconnectRequired,
} from '@/lib/bot/linear-link-authorization';
import { botPlatformLoaders, requireBotPlatformName, type BotPlatform } from '@/lib/bot/platforms';
import {
  runWithVerifiedGitHubWebhookBody,
  verifyStandardAppDelivery,
} from '@/lib/bot/github-adapter';
import { createLinearWebhookHandler } from '@/lib/bot/platforms/linear-webhook';
import { createSignedWebhookHandler } from '@/lib/bot/platforms/signed-webhook';
import { createSlackWebhookHandler } from '@/lib/bot/platforms/slack-webhook';
import { MAX_GITHUB_WEBHOOK_BODY_BYTES } from '@/lib/webhook-body';
import type { PlatformIntegration } from '@kilocode/db';

function createKiloBot<A extends Record<string, Adapter>>(adapters: A, botPlatform: BotPlatform) {
  const chatBot = new Chat({
    userName: process.env.NODE_ENV === 'production' ? 'Kilo' : 'Henk',
    adapters,
    state: getBotState(),
    logger: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
  });

  chatBot.onNewMention(async function handleIncomingMessage(
    thread: Thread,
    message: Message
  ): Promise<void> {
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

    async function promptToRelinkAccount(platformIntegration: PlatformIntegration): Promise<void> {
      const authorization = await botPlatform.authorizeBotActions?.({
        thread,
        message,
        platformIntegration,
        requireActorWriteAccess: true,
      });
      if (authorization && !authorization.allowed) {
        return;
      }
      await botPlatform.promptLinkAccount({
        thread,
        message,
        identity,
        platformIntegration,
        state: chatBot.getState(),
      });
    }

    if (!kiloUserId) {
      if (identity.platform === 'linear') {
        await unlinkKiloUser(chatBot.getState(), identity);
      }
      await promptToRelinkAccount(platformIntegration);
      return;
    }

    const organizationRoleLookup = startBotAccessOrganizationRoleLookup(
      platformIntegration,
      kiloUserId
    );
    // Early returns for a missing or blocked user discard this lookup; keep its
    // rejection from becoming unhandled.
    organizationRoleLookup?.catch(() => undefined);
    const user = await findUserById(kiloUserId);
    const hasAccess =
      !!user &&
      isBotUserAccountAvailable(user) &&
      (organizationRoleLookup
        ? await canKiloUserAccessPlatformIntegration(
            platformIntegration,
            user.id,
            user,
            organizationRoleLookup
          )
        : await canKiloUserAccessPlatformIntegration(platformIntegration, user.id, user));

    if (!user || !hasAccess) {
      if (identity.platform === 'slack' || identity.platform === 'github') {
        await retireBotActorLink({
          integrationId: platformIntegration.id,
          providerAccountId: identity.userId,
          subject: kiloUserId,
        });
        evictBotInferenceTokens({
          platform: identity.platform,
          integrationId: platformIntegration.id,
          providerAccountId: identity.userId,
          subject: kiloUserId,
        });
      }
      await unlinkKiloUser(chatBot.getState(), identity);
      await promptToRelinkAccount(platformIntegration);
      return;
    }

    if (identity.platform === 'linear') {
      try {
        await assertLinearBotLinkAuthorized({
          state: chatBot.getState(),
          identity,
          kiloUserId: user.id,
          platformIntegration,
        });
      } catch (error) {
        if (
          typeof LinearBotLinkReconnectRequired !== 'function' ||
          !(error instanceof LinearBotLinkReconnectRequired)
        ) {
          throw error;
        }
        if (!(error as { linkUnlinked?: boolean }).linkUnlinked) {
          await unlinkKiloUser(chatBot.getState(), identity);
        }
        await promptToRelinkAccount(platformIntegration);
        return;
      }
    }

    try {
      await processLinkedMessage({ thread, message, platformIntegration, user });
    } catch (error) {
      console.error('[Bot] Unhandled error in message handler:', error);
      await thread.post({ markdown: 'Sorry, something went wrong while processing your message.' });
    }
  });

  chatBot.onAction(async event => {
    await botPlatform.handleAction?.(event);
  });

  chatBot.onAssistantThreadStarted(async event => {
    await botPlatform.handleAssistantThreadStarted?.(event);
  });

  chatBot.onMemberJoinedChannel(async event => {
    await botPlatform.handleMemberJoinedChannel?.(event);
  });

  chatBot.onAppHomeOpened(async event => {
    await botPlatform.handleAppHomeOpened?.(event);
  });

  return chatBot;
}

function cacheBot<A extends Adapter, B extends { initialize(): Promise<void> }>(
  load: () => Promise<{ adapter: A; platform: BotPlatform }>,
  create: (adapter: A, platform: BotPlatform) => B
) {
  const bots = new WeakMap<A, B>();
  return async () => {
    const { adapter, platform } = await load();
    let bot = bots.get(adapter);
    if (!bot) {
      bot = create(adapter, platform);
      const failedBot = bot;
      const initialize = failedBot.initialize.bind(failedBot);
      failedBot.initialize = async function () {
        try {
          await initialize();
        } catch (error) {
          if (bots.get(adapter) === failedBot) bots.delete(adapter);
          throw error;
        }
      };
      bots.set(adapter, failedBot);
    }
    return bot;
  };
}

const githubWebhookHandlers = new WeakMap<Chat, NonNullable<Chat['webhooks']['github']>>();

const bots = {
  github: cacheBot(botPlatformLoaders.github, (adapter, platform) => {
    const bot = createKiloBot({ github: adapter }, platform);
    const webhook = bot.webhooks.github;
    githubWebhookHandlers.set(bot, webhook);
    bot.webhooks.github = createSignedWebhookHandler(
      (body, request) => verifyStandardAppDelivery(request, body),
      async (_body, request, options) => {
        await bot.initialize();
        return webhook(request, options);
      },
      { maxBodyBytes: MAX_GITHUB_WEBHOOK_BODY_BYTES }
    );
    return bot;
  }),
  linear: cacheBot(botPlatformLoaders.linear, (adapter, platform) => {
    const bot = createKiloBot({ linear: adapter }, platform);
    bot.webhooks.linear = createLinearWebhookHandler(bot, adapter);
    return bot;
  }),
  slack: cacheBot(botPlatformLoaders.slack, (adapter, platform) => {
    const bot = createKiloBot({ slack: adapter }, platform);
    bot.webhooks.slack = createSlackWebhookHandler(bot, adapter);
    return bot;
  }),
};

type PlatformBots = {
  github: Chat<{ github: GitHubAdapter }>;
  linear: Chat<{ linear: LinearAdapter }>;
  slack: Chat<{ slack: SlackAdapter }>;
};

export type PlatformBot<P extends keyof PlatformBots> = PlatformBots[P];

export function getBot<P extends keyof PlatformBots>(platform: P): Promise<PlatformBot<P>>;
export function getBot(platform: string): Promise<Chat>;
export async function getBot(platform: string): Promise<Chat> {
  return bots[requireBotPlatformName(platform)]();
}

/**
 * Dispatches a GitHub webhook whose raw body was already verified by the route.
 * Initializes the bot (preserving cache eviction on failure) and runs the unwrapped
 * adapter handler with the verified body in scope, skipping the redundant
 * createSignedWebhookHandler body read and HMAC verification.
 */
export async function handleVerifiedGitHubWebhook(
  request: Request,
  rawBody: string,
  options?: WebhookOptions
): Promise<Response> {
  const bot = await getBot('github');
  await bot.initialize();
  const webhook = githubWebhookHandlers.get(bot);
  if (!webhook) throw new Error('GitHub webhook handler is unavailable');
  return runWithVerifiedGitHubWebhookBody(rawBody, () => webhook(request, options));
}

export function restoreBotThread(bot: Chat, thread: SerializedThread): ThreadImpl {
  const adapter = bot.getAdapter(thread.adapterName);
  if (!adapter) throw new Error('Thread adapter does not match the selected bot');

  // ThreadImpl.fromJSON resolves state through Chat's process-wide singleton even if given an adapter.
  return new ThreadImpl({
    adapter,
    stateAdapter: bot.getState(),
    id: thread.id,
    channelId: thread.channelId,
    channelVisibility: thread.channelVisibility,
    currentMessage: thread.currentMessage ? Message.fromJSON(thread.currentMessage) : undefined,
    isDM: thread.isDM,
  });
}
