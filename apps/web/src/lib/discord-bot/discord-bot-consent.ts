import 'server-only';
import { randomBytes } from 'node:crypto';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { z } from 'zod';

export const DISCORD_BOT_CONSENT_PATH = '/api/discord/bot-consent';
const snowflake = z.string().regex(/^[1-9][0-9]{0,19}$/);
const state = z.strictObject({
  guildId: snowflake,
  integrationId: z.uuid(),
  organizationId: z.uuid().nullable(),
  subject: z.string().min(1).max(255),
  providerAccountId: snowflake,
});

function parseDiscordBotConsent(raw: unknown): z.infer<typeof state> | null {
  if (typeof raw !== 'string') return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  return state.safeParse(decoded).data ?? null;
}

export async function discordBotConsentUrl(input: z.infer<typeof state>): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  const redis = await getRedisClient();
  await redis.set(`discord-bot-consent:${token}`, JSON.stringify(input), { ex: 600 });
  const url = new URL(DISCORD_BOT_CONSENT_PATH, APP_URL);
  url.searchParams.set('state', token);
  return url.toString();
}

export async function readDiscordBotConsent(token: string | null, consume = false) {
  if (token === null || !/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
  const redis = await getRedisClient();
  const key = `discord-bot-consent:${token}`;
  const raw = consume ? await redis.getdel<string>(key) : await redis.get<string>(key);
  return parseDiscordBotConsent(raw);
}
