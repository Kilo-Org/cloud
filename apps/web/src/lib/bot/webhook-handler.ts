import 'server-only';
import { after } from 'next/server';
import type { Chat } from 'chat';
import { getBot } from '@/lib/bot';
import { logLinearWebhookFailure } from '@/lib/bot/platforms/linear-webhook';

export async function handleWebhook(platform: string, request: Request): Promise<Response> {
  if (platform !== 'slack' && platform !== 'linear' && platform !== 'github') {
    return new Response('Unknown platform', { status: 404 });
  }
  let bot: Chat;
  try {
    bot = await getBot(platform);
  } catch (error) {
    if (platform === 'linear') {
      logLinearWebhookFailure('load', 'other', 503);
      return new Response('Service unavailable', { status: 503 });
    }
    throw error;
  }
  const handler = bot.webhooks[platform];

  return handler(request, {
    waitUntil: task => after(() => task),
  });
}
