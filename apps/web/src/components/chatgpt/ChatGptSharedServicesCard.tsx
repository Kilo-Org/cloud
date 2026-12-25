'use client';
import * as React from 'react';

import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import {
  ByokConnectionRow,
  connectionActionClass,
} from '@/components/organizations/byok/ByokConnections';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ChatGptUsageLimitDialog } from '@/components/chatgpt/ChatGptUsageLimitDialog';
import { ChatGptUsageLinkView } from '@/components/chatgpt/ChatGptUsageLinkView';
import {
  CHATGPT_TURNED_OFF_BADGE_LABEL,
  ChatGptEnabledSwitch,
} from '@/components/chatgpt/ChatGptEnabledSwitch';
import { toast } from 'sonner';
import {
  OPENAI_CHATGPT_SHARED_SERVICES_ERROR_PARAM,
  openAiChatGptByokPath,
  startOpenAiChatGptConnect,
  stripSearchParam,
} from '@/lib/auth/openai/connect';
import type { OpenAiChatGptStatus } from '@/lib/openai-chatgpt/status';
import { signInMethodChangeErrorMessage } from '@/lib/auth/sign-in-method-change-codes';
import {
  SignInMethodCodeDialog,
  type SignInMethodChallenge,
} from '@/components/profile/SignInMethodCodeDialog';

/**
 * The organization's shared-services ChatGPT connection. It is one connection
 * per organization, it is not any member's own connection, and Kilo's shared
 * services (code reviews, the Slack bot) use it instead of
 * spending a member's plan.
 */

const CARD_TITLE = 'ChatGPT for shared services';
const DESCRIPTION = 'Use a separate ChatGPT account for code review and other shared services.';
const CONNECT_LABEL = 'Connect an OpenAI account';
const RECONNECT_LABEL = 'Reconnect';
const TRY_AGAIN_LABEL = 'Try again';
const DISCONNECT_LABEL = 'Disconnect';
const CONNECTING_LABEL = 'Redirecting to ChatGPT...';
const DISCONNECTING_LABEL = 'Disconnecting...';
const CONNECTED_LABEL = 'Connected';
const RECONNECT_BADGE_LABEL = 'Needs reconnect';
const SCOPE_NOTE =
  'Shared services in this organization use this account. It is not your own connection.';
const FALLBACK_IDENTITY_LABEL = 'your ChatGPT account';
const FALLBACK_ERROR_MESSAGE =
  'The shared services ChatGPT connection is not available. Reconnect to continue.';
const FALLBACK_RECONNECT_REQUIRED_MESSAGE =
  'The account that connected the shared-services ChatGPT connection for this organization is no longer available. An organization owner or admin can reconnect it.';
const LOAD_ERROR_MESSAGE = "We couldn't load the shared services connection. Try again.";
const CONNECT_ERROR_MESSAGE = "We couldn't connect the shared services account. Try again.";
const DISCONNECT_ERROR_MESSAGE =
  "We couldn't disconnect the shared services connection. Try again.";
const TURNED_OFF_NOTE =
  'Turned off. Shared services do not use this account until it is turned back on.';
const SET_ENABLED_ERROR_MESSAGE = "We couldn't update the shared services connection. Try again.";

const CARD_ACTION_CLASS = 'pointer-coarse:min-h-11';

/**
 * The connection is an organization setting, so only a person who manages the
 * organization may connect, reconnect or disconnect it. Membership alone is not
 * enough, and the server enforces the same rule.
 */
export function canManageSharedServices(role: string | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export type ChatGptSharedServicesCardViewProps = {
  /** `undefined` while the status query is loading. */
  status: OpenAiChatGptStatus | undefined;
  hasLoadError?: boolean;
  hasDisconnectError?: boolean;
  /** A returned `openai_error` code from a failed authorization. */
  authErrorCode?: string | null;
  isConnecting?: boolean;
  isDisconnecting?: boolean;
  isUsageLimitDismissed?: boolean;
  onConnect?: () => void;
  onDisconnect?: () => void;
  onRetry?: () => void;
  onDismissUsageLimit?: () => void;
  /** Turns the connected connection on or off without disconnecting it. */
  onEnabledChange?: (enabled: boolean) => void;
  isUpdatingEnabled?: boolean;
};

/** The email claim, or the issuer-scoped subject when the token has no email. */
function connectionIdentity(status: OpenAiChatGptStatus): string {
  return status.email ?? status.subject ?? FALLBACK_IDENTITY_LABEL;
}

function DisconnectAction({
  onDisconnect,
  isDisconnecting,
}: Pick<ChatGptSharedServicesCardViewProps, 'onDisconnect' | 'isDisconnecting'>) {
  return (
    <Button
      variant="outline"
      size="sm"
      className={CARD_ACTION_CLASS}
      onClick={onDisconnect}
      disabled={isDisconnecting}
    >
      {isDisconnecting ? DISCONNECTING_LABEL : DISCONNECT_LABEL}
    </Button>
  );
}

function ConnectAction({
  label,
  onConnect,
  isConnecting,
}: Pick<ChatGptSharedServicesCardViewProps, 'onConnect' | 'isConnecting'> & { label: string }) {
  return (
    <Button
      variant="outline"
      size="sm"
      className={connectionActionClass}
      onClick={onConnect}
      disabled={isConnecting}
    >
      {isConnecting ? CONNECTING_LABEL : label}
    </Button>
  );
}

function connectionContent({
  status,
  hasLoadError,
  hasDisconnectError,
  authErrorCode,
  isConnecting,
  isDisconnecting,
  onConnect,
  onDisconnect,
  onRetry,
  onEnabledChange,
  isUpdatingEnabled,
}: ChatGptSharedServicesCardViewProps) {
  if (hasLoadError) {
    return {
      message: <p className="type-body text-muted-foreground">{LOAD_ERROR_MESSAGE}</p>,
      actions: (
        <Button variant="outline" size="sm" className={CARD_ACTION_CLASS} onClick={onRetry}>
          {TRY_AGAIN_LABEL}
        </Button>
      ),
    };
  }

  if (authErrorCode) {
    return {
      message: (
        <p className="type-body text-muted-foreground">
          {signInMethodChangeErrorMessage(authErrorCode) ?? CONNECT_ERROR_MESSAGE}
        </p>
      ),
      actions: (
        <ConnectAction label={TRY_AGAIN_LABEL} onConnect={onConnect} isConnecting={isConnecting} />
      ),
    };
  }

  if (hasDisconnectError) {
    return {
      message: <p className="type-body text-muted-foreground">{DISCONNECT_ERROR_MESSAGE}</p>,
      actions: <DisconnectAction onDisconnect={onDisconnect} isDisconnecting={isDisconnecting} />,
    };
  }

  if (!status) {
    return {
      message: <Skeleton className="h-5 w-full max-w-80" />,
      actions: <Skeleton className="h-8 w-40" />,
    };
  }

  if (status.state === 'connected') {
    const enabled = status.enabled !== false;
    return {
      message: (
        <div className="type-body text-muted-foreground space-y-1">
          <p>Connected as {connectionIdentity(status)}</p>
          <p>{SCOPE_NOTE}</p>
          {enabled ? null : <p>{TURNED_OFF_NOTE}</p>}
        </div>
      ),
      links: <ChatGptUsageLinkView compact />,
      actions: (
        <div className="flex flex-wrap items-center gap-4">
          <ChatGptEnabledSwitch
            enabled={enabled}
            isUpdating={isUpdatingEnabled}
            onEnabledChange={onEnabledChange}
          />
          <DisconnectAction onDisconnect={onDisconnect} isDisconnecting={isDisconnecting} />
        </div>
      ),
    };
  }

  if (status.state === 'error' || status.state === 'reconnect_required') {
    // Both states mean a stored connection exists but cannot be used, so both
    // carry the server's message and the same pair of actions.
    const fallbackMessage =
      status.state === 'reconnect_required'
        ? FALLBACK_RECONNECT_REQUIRED_MESSAGE
        : FALLBACK_ERROR_MESSAGE;
    return {
      message: (
        <p className="type-body text-muted-foreground">{status.errorMessage ?? fallbackMessage}</p>
      ),
      actions: (
        <div className="flex flex-wrap items-center gap-2">
          <ConnectAction
            label={RECONNECT_LABEL}
            onConnect={onConnect}
            isConnecting={isConnecting}
          />
          <DisconnectAction onDisconnect={onDisconnect} isDisconnecting={isDisconnecting} />
        </div>
      ),
    };
  }

  return {
    message: <p className="type-body text-muted-foreground">{DESCRIPTION}</p>,
    actions: (
      <ConnectAction label={CONNECT_LABEL} onConnect={onConnect} isConnecting={isConnecting} />
    ),
  };
}

/** The card in every state; the container below wires it to tRPC and OAuth. */
export function ChatGptSharedServicesCardView(props: ChatGptSharedServicesCardViewProps) {
  const status = props.status;
  const content = connectionContent(props);
  return (
    <>
      <ByokConnectionRow
        connection="chatgpt"
        title={CARD_TITLE}
        actions={content.actions}
        links={content.links}
        badge={
          <>
            {status?.state === 'connected' ? (
              status.enabled === false ? (
                <Badge variant="beta">{CHATGPT_TURNED_OFF_BADGE_LABEL}</Badge>
              ) : (
                <Badge variant="new">{CONNECTED_LABEL}</Badge>
              )
            ) : null}
            {status?.state === 'error' || status?.state === 'reconnect_required' ? (
              <Badge variant="destructive">{RECONNECT_BADGE_LABEL}</Badge>
            ) : null}
          </>
        }
      >
        {content.message}
      </ByokConnectionRow>
      {props.status?.usageLimit && !props.isUsageLimitDismissed ? (
        <ChatGptUsageLimitDialog
          open
          code={props.status.usageLimit.code}
          onDismiss={() => props.onDismissUsageLimit?.()}
        />
      ) : null}
    </>
  );
}

/** Reads only the shared-services card's OAuth error parameter. */
export function chatGptSharedServicesCardErrorCode(searchParams: Pick<URLSearchParams, 'get'>) {
  return searchParams.get(OPENAI_CHATGPT_SHARED_SERVICES_ERROR_PARAM);
}

/** Clears only the shared-services card's OAuth error parameter from the URL. */
export function chatGptSharedServicesCardClearErrorPath(
  organizationId: string,
  searchParams: Pick<URLSearchParams, 'toString'>
): string {
  return stripSearchParam(
    openAiChatGptByokPath(organizationId),
    searchParams,
    OPENAI_CHATGPT_SHARED_SERVICES_ERROR_PARAM
  );
}

type ChatGptSharedServicesCardProps = {
  organizationId: string;
  /** The page's last requested sign-in method code; see `OpenAiChatGptCard`. */
  codeChallenge: SignInMethodChallenge | null;
  onCodeChallengeChange: (challenge: SignInMethodChallenge | null) => void;
};

function ChatGptSharedServicesCardConnected({
  organizationId,
  codeChallenge,
  onCodeChallengeChange,
}: ChatGptSharedServicesCardProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const router = useRouter();
  const searchParams = useSearchParams();
  const openaiError = chatGptSharedServicesCardErrorCode(searchParams);
  const [authErrorCode, setAuthErrorCode] = useState<string | null>(null);
  const [hasDisconnectError, setHasDisconnectError] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [dismissedUsageLimitReachedAt, setDismissedUsageLimitReachedAt] = useState<string | null>(
    null
  );

  const ownerInput = { organizationId, scope: 'shared_services' as const };

  // Show the returned error once, then strip it from the URL so a refresh does
  // not repeat the message.
  useEffect(() => {
    if (!openaiError) return;
    setAuthErrorCode(openaiError);
    router.replace(chatGptSharedServicesCardClearErrorPath(organizationId, searchParams));
  }, [openaiError, organizationId, router, searchParams]);

  const statusQuery = useQuery(trpc.openAiChatGpt.status.queryOptions(ownerInput));
  const disconnectMutation = useMutation(
    trpc.openAiChatGpt.disconnect.mutationOptions({
      onSuccess: () => {
        setHasDisconnectError(false);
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
        toast.error(SET_ENABLED_ERROR_MESSAGE);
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
    // The code step below asks for the emailed code before it starts the link.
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
          chatGptScope: 'shared_services',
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
    disconnectMutation.mutate(ownerInput);
  };

  return (
    <>
      <ChatGptSharedServicesCardView
        status={statusQuery.data}
        authErrorCode={authErrorCode}
        hasLoadError={statusQuery.isError}
        hasDisconnectError={hasDisconnectError}
        isConnecting={isConnecting}
        isDisconnecting={disconnectMutation.isPending}
        onEnabledChange={enabled => setEnabledMutation.mutate({ ...ownerInput, enabled })}
        isUpdatingEnabled={setEnabledMutation.isPending}
        isUsageLimitDismissed={
          statusQuery.data?.usageLimit?.reachedAt === dismissedUsageLimitReachedAt
        }
        onConnect={handleConnect}
        onDisconnect={handleDisconnect}
        onRetry={() => void statusQuery.refetch()}
        onDismissUsageLimit={() =>
          setDismissedUsageLimitReachedAt(statusQuery.data?.usageLimit?.reachedAt ?? null)
        }
      />
      <SignInMethodCodeDialog
        open={isCodeDialogOpen}
        change="link"
        provider="openai"
        challenge={codeChallenge}
        onChallengeChange={onCodeChallengeChange}
        onOpenChange={setIsCodeDialogOpen}
        onError={error => setAuthErrorCode(error)}
        onVerified={handleCodeVerified}
      />
    </>
  );
}

/**
 * The card on the organization BYOK page. `useSearchParams` needs a Suspense
 * boundary; the fallback is the card's own loading state.
 */
export function ChatGptSharedServicesCard(props: ChatGptSharedServicesCardProps) {
  return (
    <Suspense fallback={<ChatGptSharedServicesCardView status={undefined} />}>
      <ChatGptSharedServicesCardConnected {...props} />
    </Suspense>
  );
}
