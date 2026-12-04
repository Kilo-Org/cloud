'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useFeatureFlagEnabled } from 'posthog-js/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CHATGPT_ACCESS_FLAG } from '@kilocode/app-shared/feature-flags';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  SignInMethodCodeDialog,
  type SignInMethodChallenge,
} from '@/components/profile/SignInMethodCodeDialog';
import { consumeChatGptSignIn } from '@/lib/auth/openai/plan-offer';
import { startOpenAiChatGptConnect } from '@/lib/auth/openai/connect';

export const PLAN_OFFER_TITLE = 'Use your ChatGPT plan in Kilo?';
export const PLAN_OFFER_DESCRIPTION =
  'Eligible OpenAI model requests in Kilo can count toward your ChatGPT plan instead of your Kilo balance. Requires ChatGPT Go, Plus, Pro, or Business.';
export const PLAN_OFFER_CONNECT_LABEL = 'Connect ChatGPT plan';
export const PLAN_OFFER_DISMISS_LABEL = 'Not now';

/**
 * Offers the personal ChatGPT connection once, right after a ChatGPT sign-in,
 * to accounts without one. Connecting runs the same code step and OpenAI
 * consent as the BYOK card; "Not now" is not stored.
 */
export function ChatGptPlanOfferDialog() {
  const [isFreshChatGptSignIn, setIsFreshChatGptSignIn] = useState(false);
  const [isDismissed, setIsDismissed] = useState(false);
  const [isCodeDialogOpen, setIsCodeDialogOpen] = useState(false);
  const [codeChallenge, setCodeChallenge] = useState<SignInMethodChallenge | null>(null);
  const chatGptEnabled = useFeatureFlagEnabled(CHATGPT_ACCESS_FLAG);
  const trpc = useTRPC();
  const router = useRouter();

  useEffect(() => {
    if (consumeChatGptSignIn()) setIsFreshChatGptSignIn(true);
  }, []);

  const statusQuery = useQuery({
    ...trpc.openAiChatGpt.status.queryOptions({}),
    enabled: isFreshChatGptSignIn && chatGptEnabled === true,
  });
  const linkMutation = useMutation(trpc.user.linkAuthProvider.mutationOptions());

  const isOpen =
    isFreshChatGptSignIn &&
    !isDismissed &&
    !isCodeDialogOpen &&
    statusQuery.data?.state === 'disconnected';

  const handleCodeVerified = async (code: string, challengeId: string) => {
    await startOpenAiChatGptConnect(() =>
      linkMutation.mutateAsync({ provider: 'openai', openAiIntent: 'connect', code, challengeId })
    );
  };

  return (
    <>
      <Dialog open={isOpen} onOpenChange={open => !open && setIsDismissed(true)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{PLAN_OFFER_TITLE}</DialogTitle>
            <DialogDescription>{PLAN_OFFER_DESCRIPTION}</DialogDescription>
          </DialogHeader>
          <p className="text-muted-foreground text-sm">
            You can connect any time from{' '}
            <Link href="/byok" className="text-link underline-offset-4 hover:underline">
              Bring Your Own Key
            </Link>
            .
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsDismissed(true)}>
              {PLAN_OFFER_DISMISS_LABEL}
            </Button>
            <Button onClick={() => setIsCodeDialogOpen(true)}>{PLAN_OFFER_CONNECT_LABEL}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <SignInMethodCodeDialog
        open={isCodeDialogOpen}
        change="link"
        provider="openai"
        challenge={codeChallenge}
        onChallengeChange={setCodeChallenge}
        onOpenChange={open => {
          setIsCodeDialogOpen(open);
          if (!open) setIsDismissed(true);
        }}
        onError={error => {
          setIsDismissed(true);
          router.push(`/byok?openai_error=${encodeURIComponent(error)}`);
        }}
        onVerified={handleCodeVerified}
      />
    </>
  );
}
