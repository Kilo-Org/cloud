import 'server-only';
import { captureException } from '@sentry/nextjs';
import { z } from 'zod';
import { sanitizeForDelimiters } from '@/lib/bot/platforms/shared';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { readDiscordBotToken } from './credentials';
import { buildDiscordApiUrl, isDiscordSnowflake, parseDiscordSnowflake } from './discord-id';

export type DiscordEventContext = {
  channelId: string;
  guildId: string;
  userId: string;
  messageId: string;
};

export type DiscordChannelInfo = {
  id: string;
  name: string | null;
  type: number; // 0=text, 11=public_thread, 12=private_thread, 1=DM, etc.
  topic: string | null;
};

export type DiscordMessageForPrompt = {
  id: string;
  userId: string | null;
  content: string;
  timestamp: string;
};

export type DiscordConversationContext = {
  channel: DiscordChannelInfo | null;
  recentMessages: DiscordMessageForPrompt[];
  errors: string[];
};

const DiscordIdSchema = z.string().refine(isDiscordSnowflake);
const DiscordChannelSchema = z.object({
  id: DiscordIdSchema,
  name: z.string().nullish(),
  type: z.number(),
  topic: z.string().nullish(),
});
const DiscordMessagesSchema = z.array(
  z.object({
    id: DiscordIdSchema,
    content: z.string(),
    timestamp: z.string(),
    author: z.object({ id: DiscordIdSchema }),
  })
);

async function fetchDiscordApi<T>(
  pathSegments: string[],
  schema: z.ZodType<T>,
  query?: Record<string, string | number>
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const botToken = await readDiscordBotToken();
  if (!botToken) {
    return { ok: false, error: 'DISCORD_BOT_TOKEN is not configured' };
  }

  try {
    const response = await fetch(buildDiscordApiUrl(pathSegments, query), {
      headers: { Authorization: `Bot ${providerApiKeyHeaderValue(botToken, 'raw')}` },
    });

    if (!response.ok) {
      return { ok: false, error: `Discord API ${response.status}` };
    }

    const parsed = schema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) return { ok: false, error: 'Discord API returned invalid payload' };
    return { ok: true, data: parsed.data };
  } catch {
    return { ok: false, error: 'Discord API request failed' };
  }
}

async function getChannelInfo(
  channelId: string
): Promise<{ ok: true; channel: DiscordChannelInfo } | { ok: false; error: string }> {
  let validatedChannelId: string;
  try {
    validatedChannelId = parseDiscordSnowflake(channelId, 'channel ID');
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid channel ID' };
  }

  const result = await fetchDiscordApi(['channels', validatedChannelId], DiscordChannelSchema);
  if (!result.ok) return result;

  return {
    ok: true,
    channel: {
      id: result.data.id,
      name: result.data.name ?? null,
      type: result.data.type,
      topic: result.data.topic ?? null,
    },
  };
}

async function getChannelMessages(
  channelId: string,
  limit: number
): Promise<{ ok: true; messages: DiscordMessageForPrompt[] } | { ok: false; error: string }> {
  let validatedChannelId: string;
  try {
    validatedChannelId = parseDiscordSnowflake(channelId, 'channel ID');
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid channel ID' };
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return { ok: false, error: 'Invalid Discord channel message limit' };
  }

  const result = await fetchDiscordApi(
    ['channels', validatedChannelId, 'messages'],
    DiscordMessagesSchema,
    { limit }
  );
  if (!result.ok) return result;

  const messages = result.data.map(m => ({
    id: m.id,
    userId: m.author.id,
    content: m.content,
    timestamp: m.timestamp,
  }));

  return { ok: true, messages };
}

export async function getDiscordConversationContext(
  context: DiscordEventContext,
  limits?: { channelMessages?: number }
): Promise<DiscordConversationContext> {
  const channelMessagesLimit = limits?.channelMessages ?? 12;
  const errors: string[] = [];

  const contextIds = [
    { fieldName: 'guild ID', value: context.guildId },
    { fieldName: 'channel ID', value: context.channelId },
    { fieldName: 'user ID', value: context.userId },
    { fieldName: 'message ID', value: context.messageId },
  ];

  for (const { fieldName, value } of contextIds) {
    try {
      parseDiscordSnowflake(value, fieldName);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : `Invalid Discord ${fieldName}`);
    }
  }

  if (errors.length > 0) {
    captureException(new Error('Invalid Discord conversation context'), {
      level: 'warning',
      tags: { source: 'discord_conversation_context' },
      extra: { errors },
    });

    return { channel: null, recentMessages: [], errors };
  }

  const [channelInfoResult, messagesResult] = await Promise.all([
    getChannelInfo(context.channelId),
    getChannelMessages(context.channelId, channelMessagesLimit),
  ]);

  const channel = channelInfoResult.ok ? channelInfoResult.channel : null;
  if (!channelInfoResult.ok) {
    errors.push(`channel info: ${channelInfoResult.error}`);
  }

  const recentMessages = messagesResult.ok ? messagesResult.messages : [];
  if (!messagesResult.ok) {
    errors.push(`channel messages: ${messagesResult.error}`);
  }

  if (errors.length > 0) {
    captureException(new Error('Failed to fetch Discord conversation context'), {
      level: 'warning',
      tags: { source: 'discord_conversation_context' },
      extra: {
        guildId: context.guildId,
        channelId: context.channelId,
        errors,
      },
    });
  }

  return { channel, recentMessages, errors };
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1))}...`;
}

function getChannelTypeLabel(type: number): string {
  switch (type) {
    case 0:
      return 'text channel';
    case 1:
      return 'DM';
    case 2:
      return 'voice channel';
    case 11:
      return 'public thread';
    case 12:
      return 'private thread';
    default:
      return 'channel';
  }
}

export function formatDiscordConversationContextForPrompt(
  context: DiscordConversationContext,
  eventContext: DiscordEventContext
): string {
  const lines: string[] = ['\n\nDiscord context for this conversation:'];

  if (context.channel) {
    const channelLabel = context.channel.name
      ? `#${sanitizeForDelimiters(context.channel.name)}`
      : getChannelTypeLabel(context.channel.type);

    lines.push(
      `- Channel: ${channelLabel} (id: ${context.channel.id}, type: ${getChannelTypeLabel(context.channel.type)})`
    );
    if (context.channel.topic) {
      lines.push(`- Channel topic: ${sanitizeForDelimiters(truncate(context.channel.topic, 400))}`);
    }
  } else {
    lines.push(`- Channel: (id: ${eventContext.channelId})`);
  }

  if (context.recentMessages.length > 0) {
    lines.push('\nRecent channel messages (most recent first):');
    for (const msg of context.recentMessages) {
      const userPart = msg.userId ? `<@${sanitizeForDelimiters(msg.userId)}>` : 'unknown-user';
      const text = sanitizeForDelimiters(truncate(msg.content.replace(/\s+/g, ' ').trim(), 400));
      if (text) {
        lines.push(`- [${sanitizeForDelimiters(msg.timestamp)}] ${userPart}: ${text}`);
      }
    }
  }

  if (context.errors.length > 0) {
    lines.push('\nNote: Some Discord context could not be fetched:');
    lines.push(...context.errors.map(e => `- ${sanitizeForDelimiters(e)}`));
  }

  return lines.join('\n');
}
