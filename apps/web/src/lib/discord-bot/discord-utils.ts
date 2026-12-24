import 'server-only';
import { z } from 'zod';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { readDiscordBotToken } from './credentials';
import { buildDiscordApiUrl, isDiscordSnowflake, parseDiscordSnowflake } from './discord-id';

const DiscordMemberSchema = z.object({
  nick: z.string().nullish(),
  user: z.object({ username: z.string().optional() }).nullish(),
});

export type DiscordMentionInfo = {
  id: string;
  username?: string;
  global_name?: string;
  member?: { nick?: string };
};

export const MAX_CACHED_DISCORD_MEMBER_NAMES = 1000;
export const DISCORD_MEMBER_NAME_CACHE_TTL_MS = 5 * 60 * 1000;

type CachedMemberName = { name: string; expiresAt: number };

type InFlightMemberNameRequest = {
  promise: Promise<string | undefined>;
  token: symbol;
};

const memberNameCache = new Map<string, CachedMemberName>();
const pendingMemberNameRequests = new Map<string, InFlightMemberNameRequest>();

function memberCacheKey(guildId: string, userId: string): string {
  return `${guildId}:${userId}`;
}

/**
 * Clear cached Discord member display names. Pass a guild/user pair to clear a
 * single entry, or omit both to clear the whole cache.
 */
export function invalidateDiscordMemberNameCache(guildId?: string, userId?: string): void {
  if (guildId && userId) {
    const key = memberCacheKey(guildId, userId);
    memberNameCache.delete(key);
    pendingMemberNameRequests.delete(key);
    return;
  }
  memberNameCache.clear();
  pendingMemberNameRequests.clear();
}

function readCachedMemberName(key: string): string | undefined {
  const entry = memberNameCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    memberNameCache.delete(key);
    return undefined;
  }
  // Refresh the LRU position.
  memberNameCache.delete(key);
  memberNameCache.set(key, entry);
  return entry.name;
}

function writeCachedMemberName(key: string, name: string): void {
  memberNameCache.delete(key);
  memberNameCache.set(key, { name, expiresAt: Date.now() + DISCORD_MEMBER_NAME_CACHE_TTL_MS });
  while (memberNameCache.size > MAX_CACHED_DISCORD_MEMBER_NAMES) {
    const oldestKey = memberNameCache.keys().next().value;
    if (oldestKey === undefined) break;
    memberNameCache.delete(oldestKey);
  }
}

function mentionDisplayName(mention: DiscordMentionInfo): string | undefined {
  return mention.member?.nick || mention.global_name || mention.username || undefined;
}

/**
 * Strip the bot's own mention from a Discord message.
 * Discord mentions look like <@BOT_ID> or <@!BOT_ID> (nickname mention).
 */
export function stripDiscordBotMention(text: string, botUserId: string | null): string {
  if (!botUserId || !isDiscordSnowflake(botUserId)) return text;
  // Match both <@ID> and <@!ID> (nickname mention format)
  return text.replace(new RegExp(`<@!?${botUserId}>`, 'g'), '').trim();
}

const MAX_MENTION_HANDLE_LENGTH = 32;

/**
 * Reduces a display name to one handle-shaped word. The person mentioned chooses
 * the name and it lands inside the requester's trusted message, so it must not
 * read as a sentence, a new line, or a prompt delimiter.
 */
function mentionHandle(displayName: string): string {
  return displayName
    .normalize('NFKC')
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, MAX_MENTION_HANDLE_LENGTH);
}

/**
 * Replace Discord user mentions (<@USER_ID>) with display names.
 * Uses display names supplied by the gateway payload when available and falls
 * back to cached Discord member API lookups for any unresolved mentions.
 */
export async function replaceDiscordUserMentionsWithNames(
  text: string,
  guildId: string,
  knownMentions?: readonly DiscordMentionInfo[]
): Promise<string> {
  const botToken = await readDiscordBotToken();
  if (!botToken) return text;

  let validatedGuildId: string;
  let authorization: string;
  try {
    validatedGuildId = parseDiscordSnowflake(guildId, 'guild ID');
    authorization = `Bot ${providerApiKeyHeaderValue(botToken, 'raw')}`;
  } catch {
    return text;
  }

  const mentionRegex = /<@!?(\d+)>/g;
  const mentions = [...text.matchAll(mentionRegex)];
  if (mentions.length === 0) return text;

  // Deduplicate user IDs
  const uniqueUserIds = [...new Set(mentions.map(m => m[1]).filter(isDiscordSnowflake))];

  const nameMap = new Map<string, string>();
  if (knownMentions) {
    for (const mention of knownMentions) {
      if (!isDiscordSnowflake(mention.id)) continue;
      const displayName = mentionDisplayName(mention);
      if (displayName) {
        nameMap.set(mention.id, displayName);
      }
    }
  }

  const unresolvedUserIds = uniqueUserIds.filter(userId => !nameMap.has(userId));

  // Resolve missing names through the bounded cache and single-flight requests
  await Promise.all(
    unresolvedUserIds.map(async userId => {
      const cacheKey = memberCacheKey(validatedGuildId, userId);
      const cached = readCachedMemberName(cacheKey);
      if (cached !== undefined) {
        nameMap.set(userId, cached);
        return;
      }

      let pending = pendingMemberNameRequests.get(cacheKey);
      if (!pending) {
        const token = Symbol();
        const promise = fetchDiscordMemberName(validatedGuildId, userId, authorization).then(
          name => {
            if (pendingMemberNameRequests.get(cacheKey)?.token === token) {
              pendingMemberNameRequests.delete(cacheKey);
              if (name !== undefined) {
                writeCachedMemberName(cacheKey, name);
              }
            }
            return name;
          }
        );
        pending = { promise, token };
        pendingMemberNameRequests.set(cacheKey, pending);
      }

      const name = await pending.promise;
      if (name !== undefined) {
        nameMap.set(userId, name);
      }
    })
  );

  // Replace all mentions with resolved names
  return text.replace(mentionRegex, (match, userId: string) => {
    const handle = mentionHandle(nameMap.get(userId) ?? '');
    return handle ? `@${handle}` : match;
  });
}

async function fetchDiscordMemberName(
  validatedGuildId: string,
  userId: string,
  authorization: string
): Promise<string | undefined> {
  try {
    const response = await fetch(
      buildDiscordApiUrl(['guilds', validatedGuildId, 'members', userId]),
      {
        headers: { Authorization: authorization },
      }
    );
    if (!response.ok) return undefined;
    const member = DiscordMemberSchema.safeParse(await response.json());
    if (!member.success) return undefined;
    return member.data.nick || member.data.user?.username || userId;
  } catch {
    // Silently skip failures -- the mention ID stays in the text
    return undefined;
  }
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
