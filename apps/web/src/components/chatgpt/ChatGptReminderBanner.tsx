'use client';

import { usePathname } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { useFeatureFlagEnabled } from 'posthog-js/react';
import { Info, X } from 'lucide-react';
import { CHATGPT_ACCESS_FLAG } from '@kilocode/app-shared/feature-flags';
import { useTRPC } from '@/lib/trpc/utils';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { Banner } from '@/components/shared/Banner';
import { Button } from '@/components/ui/button';
import {
  CHATGPT_REMINDER_COPY,
  chatGptReminderCase,
  isChatGptReminderPath,
  type ChatGptReminderCase,
} from './chatgpt-reminder';

const DISMISSED_KEY = 'chatgpt-reminder-dismissed';

export function ChatGptReminderBannerView({
  reminder,
  onDismiss,
}: {
  reminder: ChatGptReminderCase;
  onDismiss: () => void;
}) {
  const copy = CHATGPT_REMINDER_COPY[reminder];

  return (
    <div className="px-4 pt-4 md:px-6">
      <Banner color="blue" role="status">
        <Banner.Icon>
          <Info />
        </Banner.Icon>
        <Banner.Content>
          <Banner.Title>{copy.title}</Banner.Title>
          <Banner.Description>{copy.description}</Banner.Description>
        </Banner.Content>
        <Banner.Action className="flex items-center gap-2">
          <Banner.Button href="/byok">{copy.action}</Banner.Button>
          <Button variant="ghost" size="icon" aria-label="Dismiss" onClick={onDismiss}>
            <X />
          </Button>
        </Banner.Action>
      </Banner>
    </div>
  );
}

export function ChatGptReminderBanner() {
  const pathname = usePathname();
  const enabled = useFeatureFlagEnabled(CHATGPT_ACCESS_FLAG) === true;
  const active = enabled && isChatGptReminderPath(pathname);
  const trpc = useTRPC();
  const [dismissed, setDismissed] = useLocalStorage<ChatGptReminderCase[]>(DISMISSED_KEY, [], {
    initializeWithValue: false,
  });

  const { data: status } = useQuery({
    ...trpc.openAiChatGpt.status.queryOptions({}),
    enabled: active,
  });
  const { data: providers } = useQuery({
    ...trpc.user.getAuthProviders.queryOptions(),
    enabled: active,
  });
  const { data: keys } = useQuery({
    ...trpc.byok.list.queryOptions({}),
    enabled: active,
  });

  if (!active || !status || !providers || !keys) return null;

  const reminder = chatGptReminderCase({
    status: status.state,
    signsInWithChatGpt: providers.providers.some(p => p.provider === 'openai'),
    hasOpenAiApiKey: keys.some(key => key.provider_id === 'openai'),
  });
  if (!reminder || dismissed.includes(reminder)) return null;

  return (
    <ChatGptReminderBannerView
      reminder={reminder}
      onDismiss={() => setDismissed([...dismissed, reminder])}
    />
  );
}
