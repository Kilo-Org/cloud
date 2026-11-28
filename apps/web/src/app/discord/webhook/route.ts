import crypto from 'crypto';
import type { NextRequest } from 'next/server';
import { after, NextResponse } from 'next/server';
import { InteractionType, InteractionResponseType } from 'discord-interactions';
import { verifyDiscordRequest } from '@/lib/discord/verify-request';
import { DISCORD_PUBLIC_KEY } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { discordGatewayMessageRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { untilAborted } from '@kilocode/web-shared/lib/until-aborted';
import { processDiscordBotMessage } from '@/lib/discord-bot';
import { isPlatformIntegrationActive } from '@/lib/integrations/core/health';
import {
  getInstallationByGuildId,
  postDiscordMessage,
  addDiscordReaction,
  removeDiscordReaction,
} from '@/lib/integrations/discord-service';
import {
  stripDiscordBotMention,
  replaceDiscordUserMentionsWithNames,
  truncateForDiscord,
} from '@/lib/discord-bot/discord-utils';
import { getDevUserSuffix } from '@/lib/slack-bot/dev-user-info';
import {
  parseForwardedGatewayMessageEvent,
  type ForwardedGatewayEvent,
} from '@/lib/discord-bot/forwarded-gateway-event';
import { shouldProcessGatewayMessage } from '@/lib/discord-bot/gateway-message';

export const maxDuration = 800;

/**
 * Reaction emoji for processing state
 */
const PROCESSING_EMOJI = '\u23f3'; // hourglass
const COMPLETE_EMOJI = '\u2705'; // white check mark
const MESSAGE_ACCEPTANCE_TTL_SECONDS = 900;
// The gateway listener has 10 seconds total for up to three attempts, including retry backoff.
const GATEWAY_CREDENTIAL_BUDGET_MS = 2_000;

/**
 * Discord webhook handler.
 * Handles:
 * 1. Discord HTTP Interactions (PING verification, slash commands)
 * 2. Forwarded Gateway events (MESSAGE_CREATE from the Gateway listener)
 */
export async function POST(request: NextRequest) {
  const rawBody = await request.text();

  // Check if this is a forwarded Gateway event (from our Gateway listener)
  const gatewayToken = request.headers.get('x-discord-gateway-token');
  if (gatewayToken) {
    const deadlineAt = performance.now() + GATEWAY_CREDENTIAL_BUDGET_MS;
    const deadline = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(GATEWAY_CREDENTIAL_BUDGET_MS),
    ]);
    const checkDeadline = () => {
      deadline.throwIfAborted();
      // An awaited read can settle after the cutoff but before the timeout event runs.
      if (performance.now() >= deadlineAt) throw new Error('Gateway credential budget expired');
    };

    let botToken: string;
    try {
      checkDeadline();
      botToken = await untilAborted(readServerSecret('DISCORD_BOT_TOKEN'), deadline);
      checkDeadline();
    } catch {
      return messageAdmissionUnavailable();
    }
    if (!botToken || !timingSafeTokenEqual(gatewayToken, botToken)) {
      return new NextResponse('Unauthorized', { status: 401 });
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      return new NextResponse('Invalid gateway event', { status: 400 });
    }

    const event = parseForwardedGatewayMessageEvent(parsedBody);
    if (!event) {
      return new NextResponse('Invalid gateway event', { status: 400 });
    }

    if (!shouldProcessGatewayMessage(event)) {
      return new NextResponse(null, { status: 200 });
    }

    try {
      checkDeadline();
      const redis = await untilAborted(getRedisClient(), deadline);
      checkDeadline();
      // Once the dedup write starts, honor any successful claim rather than abandoning it.
      const accepted = await redis.set(
        discordGatewayMessageRedisKey(event.botUserId, event.data.id),
        '1',
        { nx: true, ex: MESSAGE_ACCEPTANCE_TTL_SECONDS }
      );
      if (accepted !== 'OK') {
        return new NextResponse(null, { status: 200 });
      }
    } catch {
      return messageAdmissionUnavailable();
    }

    after(() => processGatewayMessage(event));
    return new NextResponse(null, { status: 200 });
  }

  // Otherwise, this is a Discord HTTP Interaction -- verify signature
  if (!DISCORD_PUBLIC_KEY) {
    console.error('[DiscordBot:Webhook] DISCORD_PUBLIC_KEY is not configured');
    return new NextResponse('Server misconfigured', { status: 500 });
  }

  const signature = request.headers.get('x-signature-ed25519');
  const timestamp = request.headers.get('x-signature-timestamp');

  const isValid = await verifyDiscordRequest(rawBody, signature, timestamp, DISCORD_PUBLIC_KEY);
  if (!isValid) {
    console.error('[DiscordBot:Webhook] Invalid Discord signature');
    return new NextResponse('Invalid signature', { status: 401 });
  }

  const body = JSON.parse(rawBody);

  // Handle PING (Discord endpoint verification)
  if (body.type === InteractionType.PING) {
    console.log('[DiscordBot:Webhook] PING received, responding with PONG');
    return NextResponse.json({ type: InteractionResponseType.PONG });
  }

  // Handle Application Commands (slash commands) - placeholder for future
  if (body.type === InteractionType.APPLICATION_COMMAND) {
    console.log('[DiscordBot:Webhook] Slash command received:', body.data?.name);
    return NextResponse.json({
      type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: 'Kilo Bot is here! Slash command support coming soon.',
      },
    });
  }

  return new NextResponse(null, { status: 200 });
}

function messageAdmissionUnavailable() {
  console.error('[DiscordBot:Webhook] Message admission unavailable');
  return new NextResponse('Service unavailable', { status: 503 });
}

/**
 * Process a message forwarded from the Discord Gateway.
 * This handles @mentions of the bot in channels.
 */
async function processGatewayMessage(event: ForwardedGatewayEvent) {
  const message = event.data;
  console.log(
    '[DiscordBot:Webhook] Processing gateway message from',
    message.author.username,
    'in guild',
    message.guild_id
  );

  const { content, channel_id: channelId, guild_id: guildId, author, id: messageId } = message;

  // A suspended connection must not react, reply, or start a session, so the
  // status is resolved before any visible side effect.
  const installation = await getInstallationByGuildId(guildId);
  if (!installation || !isPlatformIntegrationActive(installation)) {
    console.log('[DiscordBot:Webhook] Refused gateway message for inactive installation', {
      guildId,
      integrationStatus: installation?.integration_status ?? null,
    });
    return;
  }

  const cleanedText = stripDiscordBotMention(content, event.botUserId);

  // Resolve user mentions to display names
  const resolvedText = await replaceDiscordUserMentionsWithNames(cleanedText, guildId);

  // Add processing reaction
  await addDiscordReaction(channelId, messageId, PROCESSING_EMOJI);

  const startTime = Date.now();

  // Process through bot
  const result = await processDiscordBotMessage(resolvedText, guildId, {
    channelId,
    guildId,
    userId: author.id,
    messageId,
  });

  const responseTimeMs = Date.now() - startTime;
  console.log(`[DiscordBot:Webhook] Bot processing completed in ${responseTimeMs}ms`);

  // Defence in depth: the bot re-checks the installation, and the status can
  // change between the lookup above and the model call.
  if (result.error === 'installation_not_active') {
    console.log('[DiscordBot:Webhook] Skipped reply for inactive installation', { guildId });
    // The processing reaction was added before the model call, so it is removed
    // here too: this return ends the work for the message, and the hourglass
    // would otherwise stay on it with nothing left to replace it.
    let removal = await removeDiscordReaction(channelId, messageId, PROCESSING_EMOJI);
    // A 429, a 5xx, or a transport error leaves the reaction in place, so the
    // removal gets the same single retry as the reply path below.
    if (!removal.ok) {
      removal = await removeDiscordReaction(channelId, messageId, PROCESSING_EMOJI);
    }
    if (!removal.ok) {
      // No reply follows, so the operator report is the only record of the
      // hourglass that stayed on the message.
      console.error('[DiscordBot:Webhook] Failed to remove processing reaction', {
        guildId,
        messageId,
        error: removal.error,
      });
    }
    return;
  }

  // Post the response as a reply to the original message
  const responseWithDevInfo = result.response + getDevUserSuffix();
  const responseText = truncateForDiscord(responseWithDevInfo);
  const postResult = await postDiscordMessage(channelId, responseText, {
    messageReference: { message_id: messageId },
  });

  console.log(
    '[DiscordBot:Webhook] Response posted:',
    postResult.ok ? 'success' : postResult.error
  );

  // Replace processing reaction with complete reaction
  const [removeResult] = await Promise.all([
    removeDiscordReaction(channelId, messageId, PROCESSING_EMOJI),
    addDiscordReaction(channelId, messageId, COMPLETE_EMOJI),
  ]);
  // Retry removal once if it failed (e.g. due to rate limiting)
  if (!removeResult.ok) {
    await removeDiscordReaction(channelId, messageId, PROCESSING_EMOJI);
  }
}

function timingSafeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    // Compare a with itself to avoid leaking length via timing,
    // then return false.
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}
