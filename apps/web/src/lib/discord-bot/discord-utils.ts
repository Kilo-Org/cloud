import 'server-only';
import { isDiscordSnowflake, parseDiscordSnowflake } from './discord-id';

/**
 * Strip the bot's own mention from a Discord message.
 * Discord mentions look like <@BOT_ID> or <@!BOT_ID> (nickname mention).
 */
export function stripDiscordBotMention(text: string, botUserId: string | null): string {
  if (!botUserId || !isDiscordSnowflake(botUserId)) return text;
  // Match both <@ID> and <@!ID> (nickname mention format)
  return text.replace(new RegExp(`<@!?${botUserId}>`, 'g'), '').trim();
}

/**
 * Check if a message is from a bot.
 */
export function isDiscordBotMessage(message: { author?: { bot?: boolean } }): boolean {
  return message.author?.bot === true;
}

/**
 * Build a Discord message link.
 */
export function buildDiscordMessageLink(
  guildId: string,
  channelId: string,
  messageId: string
): string {
  const validatedGuildId = parseDiscordSnowflake(guildId, 'guild ID');
  const validatedChannelId = parseDiscordSnowflake(channelId, 'channel ID');
  const validatedMessageId = parseDiscordSnowflake(messageId, 'message ID');
  return `https://discord.com/channels/${validatedGuildId}/${validatedChannelId}/${validatedMessageId}`;
}

/**
 * Discord has a 2000 character message limit. Truncate if needed.
 */
export function truncateForDiscord(text: string, maxLength = 2000): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 3) + '...';
}
