import 'server-only';
import { after } from 'next/server';
import type { Chat } from 'chat';
import {
  isSecretUnavailableError,
  secretUnavailableResponse,
} from '@kilocode/web-shared/lib/server-secret';
import { getBot } from '@/lib/bot';

export async function handleWebhook(platform: string, request: Request): Promise<Response> {
  if (platform !== 'slack' && platform !== 'linear' && platform !== 'github') {
    return new Response('Unknown platform', { status: 404 });
  }
  try {
    const bot: Chat = await getBot(platform);
    const handler = bot.webhooks[platform];

    return await handler(request, {
      waitUntil: task => after(() => task),
    });
  } catch (error) {
    if (isSecretUnavailableError(error)) {
      return secretUnavailableResponse();
    }
    throw error;
  }
}
