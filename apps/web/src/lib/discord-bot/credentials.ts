import 'server-only';
import { DISCORD_BOT_TOKEN } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret, serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';

export async function readDiscordBotToken(): Promise<string> {
  const token = await readServerSecret('DISCORD_BOT_TOKEN', DISCORD_BOT_TOKEN).catch(() => {
    throw new Error('Discord bot credentials unavailable');
  });
  if (!token && serverSecretFromSts('DISCORD_BOT_TOKEN')) {
    throw new Error('Discord bot credentials unavailable');
  }
  return token;
}
