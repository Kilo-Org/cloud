import type { OpenAiChatGptStatus } from '@/lib/openai-chatgpt/status';

export type ChatGptReminderCase = 'api_key' | 'subscription_disconnected' | 'reconnect';

export type ChatGptReminderCopy = {
  title: string;
  description: string;
  action: string;
};

export const CHATGPT_REMINDER_COPY: Record<ChatGptReminderCase, ChatGptReminderCopy> = {
  api_key: {
    title: 'Use your ChatGPT subscription instead of an API key',
    description:
      'Sign in with ChatGPT, then connect your ChatGPT subscription to use OpenAI models without per-token API billing.',
    action: 'Go to BYOK',
  },
  subscription_disconnected: {
    title: "Your ChatGPT subscription isn't connected",
    description:
      "You sign in with ChatGPT, but Kilo isn't using your subscription yet. Connect it to use OpenAI models without an API key.",
    action: 'Connect subscription',
  },
  reconnect: {
    title: 'Your ChatGPT subscription needs to be reconnected',
    description: 'Reconnect to keep using OpenAI models with your subscription.',
    action: 'Reconnect',
  },
};

export function chatGptReminderCase({
  status,
  signsInWithChatGpt,
  hasOpenAiApiKey,
}: {
  status: OpenAiChatGptStatus['state'];
  signsInWithChatGpt: boolean;
  hasOpenAiApiKey: boolean;
}): ChatGptReminderCase | null {
  if (status === 'connected') return null;
  if (status === 'error' || status === 'reconnect_required') return 'reconnect';
  if (signsInWithChatGpt) return 'subscription_disconnected';
  if (hasOpenAiApiKey) return 'api_key';
  return null;
}

const DISMISSAL_WINDOW_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

export function chatGptReminderWindow(now: Date): number {
  return Math.floor(now.getTime() / DAY_MS / DISMISSAL_WINDOW_DAYS);
}
