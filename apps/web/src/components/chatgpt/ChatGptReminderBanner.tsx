'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useFeatureFlagEnabled } from 'posthog-js/react';
import { Info, X } from 'lucide-react';
import { CHATGPT_ACCESS_FLAG } from '@kilocode/app-shared/feature-flags';
import { useTRPC } from '@/lib/trpc/utils';
import { Banner } from '@/components/shared/Banner';
import { Button } from '@/components/ui/button';
import { startOpenAiChatGptConnect } from '@/lib/auth/openai/connect';
import { SIGN_IN_METHOD_CHANGE_ERROR_MESSAGES } from '@/lib/auth/sign-in-method-change-codes';
import {
  SignInMethodCodeDialog,
  type SignInMethodChallenge,
} from '@/components/profile/SignInMethodCodeDialog';
import {
  CHATGPT_REMINDER_COPY,
  chatGptReminderCase,
  type ChatGptReminderCase,
} from '@/lib/chatgpt-reminder';
import { isChatGptReminderPath } from './chatgpt-reminder';

const DISMISSED_KEY = 'chatgpt-reminder-dismissed';
const CONNECTING_LABEL = 'Redirecting to ChatGPT...';
const CONNECT_ERROR_MESSAGE = "We couldn't connect ChatGPT. Try again.";

function readDismissed(): ChatGptReminderCase[] {
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(DISMISSED_KEY) ?? '[]');
    return Array.isArray(parsed)
      ? parsed.filter((value): value is ChatGptReminderCase =>
          Object.hasOwn(CHATGPT_REMINDER_COPY, value)
        )
      : [];
  } catch {
    return [];
  }
}

export function ChatGptReminderBannerView({
  reminder,
  onDismiss,
  onConnect,
  isConnecting = false,
}: {
  reminder: ChatGptReminderCase;
  onDismiss: () => void;
  onConnect?: () => void;
  isConnecting?: boolean;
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
          {onConnect ? (
            <Banner.Button onClick={isConnecting ? undefined : onConnect}>
              {isConnecting ? CONNECTING_LABEL : copy.action}
            </Banner.Button>
          ) : (
            <Banner.Button href="/byok">{copy.action}</Banner.Button>
          )}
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
  const [dismissed, setDismissed] = useState<ChatGptReminderCase[]>([]);

  useEffect(() => {
    setDismissed(readDismissed());
  }, []);

  const dismiss = (reminder: ChatGptReminderCase) => {
    const next = [...dismissed, reminder];
    window.sessionStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
    setDismissed(next);
  };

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

  const linkMutation = useMutation(trpc.user.linkAuthProvider.mutationOptions());
  const [isCodeDialogOpen, setIsCodeDialogOpen] = useState(false);
  const [codeChallenge, setCodeChallenge] = useState<SignInMethodChallenge | null>(null);
  const [isConnecting, setIsConnecting] = useState(false);

  const handleCodeVerified = async (code: string, challengeId: string) => {
    setIsConnecting(true);
    try {
      await startOpenAiChatGptConnect(() =>
        linkMutation.mutateAsync({ provider: 'openai', openAiIntent: 'connect', code, challengeId })
      );
    } catch (error) {
      setIsConnecting(false);
      throw error;
    }
  };

  if (!active || !status || !providers || !keys) return null;

  const reminder = chatGptReminderCase({
    status: status.state,
    signsInWithChatGpt: providers.providers.some(p => p.provider === 'openai'),
    hasOpenAiApiKey: keys.some(key => key.provider_id === 'openai'),
  });
  if (!reminder || dismissed.includes(reminder)) return null;

  const startsConnect = reminder === 'subscription_disconnected';

  return (
    <>
      <ChatGptReminderBannerView
        reminder={reminder}
        onDismiss={() => dismiss(reminder)}
        onConnect={startsConnect ? () => setIsCodeDialogOpen(true) : undefined}
        isConnecting={isConnecting}
      />
      {startsConnect ? (
        <SignInMethodCodeDialog
          open={isCodeDialogOpen}
          change="link"
          provider="openai"
          challenge={codeChallenge}
          onChallengeChange={setCodeChallenge}
          onOpenChange={setIsCodeDialogOpen}
          onError={code =>
            toast.error(SIGN_IN_METHOD_CHANGE_ERROR_MESSAGES[code] ?? CONNECT_ERROR_MESSAGE)
          }
          onVerified={handleCodeVerified}
        />
      ) : null}
    </>
  );
}
