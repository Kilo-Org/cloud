'use client';

import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { openAiChatGptByokPath, startOpenAiChatGptConnect } from '@/lib/auth/openai/connect';
import { signInMethodChangeErrorMessage } from '@/lib/auth/sign-in-method-change-codes';
import type { OpenAiChatGptStatus } from '@/lib/openai-chatgpt/status';

const AUTH_ERROR_PARAM = 'openai_error';

export type ChatGptConnectionScope = 'personal' | 'shared_services';

export type ChatGptConnectionBodyState =
  | { kind: 'load_error' }
  | { kind: 'disconnect_error' }
  | { kind: 'auth_error'; code: string; hasStoredConnection: boolean }
  | { kind: 'loading' }
  | { kind: 'disconnected' }
  | { kind: 'connected'; status: OpenAiChatGptStatus }
  | { kind: 'needs_reconnect'; status: OpenAiChatGptStatus };

type BodyStateInput = {
  status: OpenAiChatGptStatus | undefined;
  hasLoadError?: boolean;
  hasDisconnectError?: boolean;
  authErrorCode?: string | null;
};

export function resolveChatGptConnectionBodyState({
  status,
  hasLoadError,
  hasDisconnectError,
  authErrorCode,
}: BodyStateInput): ChatGptConnectionBodyState {
  if (hasLoadError) {
    return { kind: 'load_error' };
  }
  if (hasDisconnectError) {
    return { kind: 'disconnect_error' };
  }
  if (authErrorCode && status?.state !== 'connected') {
    return {
      kind: 'auth_error',
      code: authErrorCode,
      hasStoredConnection: status?.state === 'error' || status?.state === 'reconnect_required',
    };
  }
  if (!status) {
    return { kind: 'loading' };
  }
  if (status.state === 'disconnected') {
    return { kind: 'disconnected' };
  }
  if (status.state === 'connected') {
    return { kind: 'connected', status };
  }
  return { kind: 'needs_reconnect', status };
}

export function chatGptAuthErrorMessage(code: string, genericMessage: string): string {
  const signInMethodChangeMessage = signInMethodChangeErrorMessage(code);
  if (signInMethodChangeMessage) {
    return signInMethodChangeMessage;
  }
  if (code === 'access_denied') {
    return 'ChatGPT was not connected. Try again.';
  }
  if (code === 'TURNSTILE_REQUIRED') {
    return 'ChatGPT was not connected in time. Try again.';
  }
  return genericMessage;
}

type UseChatGptConnectionOptions = {
  organizationId?: string;
  scope: ChatGptConnectionScope;
  setEnabledErrorMessage: string;
};

export function useChatGptConnection({
  organizationId,
  scope,
  setEnabledErrorMessage,
}: UseChatGptConnectionOptions) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const router = useRouter();
  const searchParams = useSearchParams();
  const openaiError = searchParams.get(AUTH_ERROR_PARAM);
  const [authErrorCode, setAuthErrorCode] = useState<string | null>(null);
  const [hasDisconnectError, setHasDisconnectError] = useState(false);
  // Held from the connect click until the browser leaves for OpenAI. The
  // linking-session mutation settles before `signIn` finishes the redirect, so
  // `linkMutation.isPending` alone would drop the busy state too early and make
  // the button look idle (and clickable) while the redirect is still in flight.
  const [isConnecting, setIsConnecting] = useState(false);

  // The message is dismissed per recorded limit, so a later limit shows it
  // again instead of staying hidden for the rest of the session.
  const [dismissedUsageLimitReachedAt, setDismissedUsageLimitReachedAt] = useState<string | null>(
    null
  );

  const ownerInput =
    scope === 'shared_services'
      ? { organizationId: organizationId as string, scope: 'shared_services' as const }
      : organizationId
        ? { organizationId }
        : {};

  // Show the returned error once, then strip it from the URL so a refresh does
  // not repeat the message.
  useEffect(() => {
    if (!openaiError) return;
    setAuthErrorCode(openaiError);
    router.replace(openAiChatGptByokPath(organizationId));
  }, [openaiError, organizationId, router]);

  const statusQuery = useQuery(trpc.openAiChatGpt.status.queryOptions(ownerInput));
  const disconnectMutation = useMutation(
    trpc.openAiChatGpt.disconnect.mutationOptions({
      onSuccess: () => {
        setHasDisconnectError(false);
        setAuthErrorCode(null);
        void queryClient.invalidateQueries({
          queryKey: trpc.openAiChatGpt.status.queryKey(ownerInput),
        });
        void queryClient.invalidateQueries({ queryKey: trpc.models.selectorList.pathKey() });
      },
      onError: () => {
        setHasDisconnectError(true);
      },
    })
  );
  const setEnabledMutation = useMutation(
    trpc.openAiChatGpt.setEnabled.mutationOptions({
      // A status read already in flight may predate the change, so it must not
      // land after it and put the old state back on the card.
      onMutate: async () => {
        await queryClient.cancelQueries({
          queryKey: trpc.openAiChatGpt.status.queryKey(ownerInput),
        });
      },
      onError: () => {
        toast.error(setEnabledErrorMessage);
      },
      onSettled: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.openAiChatGpt.status.queryKey(ownerInput),
        });
        void queryClient.invalidateQueries({ queryKey: trpc.models.selectorList.pathKey() });
      },
    })
  );
  const linkMutation = useMutation(trpc.user.linkAuthProvider.mutationOptions());
  const [isCodeDialogOpen, setIsCodeDialogOpen] = useState(false);

  const handleConnect = () => {
    setAuthErrorCode(null);
    setIsCodeDialogOpen(true);
  };

  const handleCodeVerified = async (code: string, challengeId: string) => {
    setIsConnecting(true);
    try {
      await startOpenAiChatGptConnect(() =>
        linkMutation.mutateAsync({
          provider: 'openai',
          openAiIntent: 'connect',
          organizationId,
          ...(scope === 'shared_services' ? { chatGptScope: 'shared_services' as const } : {}),
          code,
          challengeId,
        })
      );
    } catch (error) {
      // Only a failed attempt releases the busy state; a successful one
      // navigates away with the label still pending.
      setIsConnecting(false);
      throw error;
    }
  };

  const handleDisconnect = () => {
    setHasDisconnectError(false);
    setAuthErrorCode(null);
    disconnectMutation.mutate(ownerInput);
  };

  const handleRetryLoad = () => {
    void statusQuery.refetch();
  };

  return {
    status: statusQuery.data,
    authErrorCode,
    hasLoadError: statusQuery.isError,
    hasDisconnectError,
    isConnecting,
    isDisconnecting: disconnectMutation.isPending,
    isUpdatingEnabled: setEnabledMutation.isPending,
    isUsageLimitDismissed: statusQuery.data?.usageLimit?.reachedAt === dismissedUsageLimitReachedAt,
    onConnect: handleConnect,
    onDisconnect: handleDisconnect,
    onRetry: handleRetryLoad,
    onEnabledChange: (enabled: boolean) => setEnabledMutation.mutate({ ...ownerInput, enabled }),
    onDismissUsageLimit: () => {
      setDismissedUsageLimitReachedAt(statusQuery.data?.usageLimit?.reachedAt ?? null);
    },
    codeDialogProps: {
      open: isCodeDialogOpen,
      onOpenChange: setIsCodeDialogOpen,
      onError: (error: string) => setAuthErrorCode(error),
      onVerified: handleCodeVerified,
    },
  };
}
