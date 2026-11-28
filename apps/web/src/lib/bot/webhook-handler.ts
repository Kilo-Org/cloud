import 'server-only';
import { after } from 'next/server';
import { getBot, type KiloBot } from '@/lib/bot';

type Platform = keyof KiloBot['webhooks'];

const PLATFORMS: Record<Platform, true> = { github: true, slack: true, linear: true };

function isPlatform(platform: string): platform is Platform {
  return Object.hasOwn(PLATFORMS, platform);
}

export async function handleWebhook(platform: string, request: Request): Promise<Response> {
  // Checked before the bot is built, so an unknown platform reads no adapter secret.
  if (!isPlatform(platform)) {
    return new Response('Unknown platform', { status: 404 });
  }

  const bot = await getBot();
  return bot.webhooks[platform](request, {
    waitUntil: task => after(() => task),
  });
}
