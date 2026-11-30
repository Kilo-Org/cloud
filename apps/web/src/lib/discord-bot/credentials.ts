import 'server-only';
import { readServerSecret, serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';

export async function readDiscordBotToken(): Promise<string> {
  const token = await readServerSecret('DISCORD_BOT_TOKEN').catch(() => {
    throw new Error('Discord bot credentials unavailable');
  });
  if (!token && serverSecretFromSts('DISCORD_BOT_TOKEN')) {
    throw new Error('Discord bot credentials unavailable');
  }
  return token;
}
