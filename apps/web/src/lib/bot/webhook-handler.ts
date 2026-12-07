import 'server-only';
import { after } from 'next/server';
import type { Chat } from 'chat';
import { getBot } from '@/lib/bot';

export async function handleWebhook(platform: string, request: Request): Promise<Response> {
  if (platform !== 'slack' && platform !== 'linear' && platform !== 'github') {
    return new Response('Unknown platform', { status: 404 });
  }
  const bot: Chat = await getBot(platform);
  const handler = bot.webhooks[platform];

  return handler(request, {
    waitUntil: task => after(() => task),
  });
}
