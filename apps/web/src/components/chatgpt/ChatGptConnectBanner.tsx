'use client';

import { useFeatureFlagEnabled } from 'posthog-js/react';
import { CHATGPT_ACCESS_FLAG } from '@kilocode/app-shared/feature-flags';
import { OpenAILogo } from '@/components/auth/OpenAILogo';
import { Banner } from '@/components/shared/Banner';

export function ChatGptConnectBannerView() {
  return (
    <Banner className="bg-card text-card-foreground border-border">
      <Banner.Icon>
        <OpenAILogo />
      </Banner.Icon>
      <Banner.Content>
        <Banner.Title>Use your ChatGPT subscription in Kilo</Banner.Title>
        <Banner.Description>
          You signed up with ChatGPT. Connect your subscription in Bring Your Own Key settings to
          use OpenAI models without an API key.
        </Banner.Description>
      </Banner.Content>
      <Banner.Button href="/byok">Connect your own ChatGPT subscription</Banner.Button>
    </Banner>
  );
}

export function ChatGptConnectBanner() {
  const chatGptEnabled = useFeatureFlagEnabled(CHATGPT_ACCESS_FLAG);
  if (chatGptEnabled !== true) return null;

  return <ChatGptConnectBannerView />;
}
