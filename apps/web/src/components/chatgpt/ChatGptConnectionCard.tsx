'use client';

import * as React from 'react';
import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import {
  ByokConnectionRow,
  connectionActionClass,
} from '@/components/organizations/byok/ByokConnections';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ChatGptUsageLimitDialog } from '@/components/chatgpt/ChatGptUsageLimitDialog';
import { ChatGptUsageLinkView } from '@/components/chatgpt/ChatGptUsageLinkView';
import {
  CHATGPT_TURNED_OFF_BADGE_LABEL,
  ChatGptEnabledSwitch,
} from '@/components/chatgpt/ChatGptEnabledSwitch';
import { formatByokDate } from '@/lib/byok/format-date';
import {
  openAiChatGptByokPath,
  openAiChatGptErrorParam,
  startOpenAiChatGptConnect,
  stripSearchParam,
} from '@/lib/auth/openai/connect';
import type { OpenAiChatGptStatus } from '@/lib/openai-chatgpt/status';
import { signInMethodChangeErrorMessage } from '@/lib/auth/sign-in-method-change-codes';
import {
  SHARED_AUTH_ERRORS,
  canonicalAuthErrorCode,
} from '@/components/auth/auth-error-classification';
import {
  SignInMethodCodeDialog,
  type SignInMethodChallenge,
} from '@/components/profile/SignInMethodCodeDialog';

/**
 * Shared implementation of the personal and organization shared-services
 * "Sign in with ChatGPT" cards. Both cards differ only in copy, scope, owner
 * input and which account the OAuth flow links.
 */

const CARD_ACTION_CLASS = 'pointer-coarse:min-h-11';

export type ChatGptConnectionCardVariant = 'personal' | 'shared_services';

export type ChatGptConnectionCardCopy = {
  title: string;
  description: string;
  scopeNote: string;
  showScopeNoteWhenOrganization: boolean;
  showConnectedDate: boolean;
  connectLabel: string;
  reconnectLabel: string;
  tryAgainLabel: string;
  disconnectLabel: string;
  connectingLabel: string;
  disconnectingLabel: string;
  connectedLabel: string;
  reconnectBadgeLabel: string;
  fallbackIdentityLabel: string;
  fallbackErrorMessage: string;
  fallbackReconnectRequiredMessage: string;
  loadErrorMessage: string;
  connectErrorMessage: string;
  disconnectErrorMessage: string;
  turnedOffNote: string;
  setEnabledErrorMessage: string;
};

export type ChatGptConnectionCardViewProps = {
  /** `undefined` while the status query is loading. */
  status: OpenAiChatGptStatus | undefined;
  /** A returned OAuth error code replaces the message but keeps the stored connection's actions. */
  authErrorCode?: string | null;
  /** The status query failed: show a message and a retry instead of a skeleton. */
  hasLoadError?: boolean;
  /** The last disconnect attempt failed: keep the retry action on the card. */
  hasDisconnectError?: boolean;
  onConnect?: () => void;
  onDisconnect?: () => void;
  onRetry?: () => void;
  isConnecting?: boolean;
  isDisconnecting?: boolean;
  /** Personal organization scope: the connection is the member's own, not the organization's. */
  isOrganization?: boolean;
  /** The recorded plan limit is dismissed: the card stops showing the message. */
  isUsageLimitDismissed?: boolean;
  onDismissUsageLimit?: () => void;
  /** Turns the connected connection on or off without disconnecting it. */
  onEnabledChange?: (enabled: boolean) => void;
  isUpdatingEnabled?: boolean;
  /** Variant copy; supplied by the public wrapper components. */
  copy: ChatGptConnectionCardCopy;
};

/** The connect-specific failure copy, keyed by the returned authorization error code. */
const CONNECT_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  access_denied: 'ChatGPT was not connected. Try again.',
  AccessDenied: 'ChatGPT was not connected. Try again.',
  TURNSTILE_REQUIRED: 'ChatGPT was not connected in time. Try again.',
  BLOCKED:
    'Your access to our services has been restricted. Your account is blocked, so ChatGPT was not connected. Contact support if you believe this is an error.',
  OAuthCallback:
    'OpenAI sign-in failed because it could not complete the ChatGPT connection. Try again.',
  OAuthAccountNotLinked:
    'This ChatGPT account is already linked to another user or Kilo account. Sign in with that account or use a different ChatGPT account.',
};

/** The shared auth guidance text for a known code, or undefined when one side cannot render it. */
function sharedAuthErrorMessage(code: string): string | undefined {
  const canonicalCode = canonicalAuthErrorCode(code);
  if (canonicalCode === 'BLOCKED' || !Object.hasOwn(SHARED_AUTH_ERRORS, canonicalCode)) {
    return undefined;
  }
  const { body } = SHARED_AUTH_ERRORS[canonicalCode as keyof typeof SHARED_AUTH_ERRORS];
  switch (body.kind) {
    case 'text':
      return body.text;
    case 'with-support-link':
      return `${body.before}contact support${body.after}`;
    case 'admission-required':
      return body.webText;
    default:
      return undefined;
  }
}

/** The declined/failed authorization copy, keyed by the returned error code. */
function openAiChatGptAuthErrorMessage(code: string, fallbackMessage: string): string {
  const signInMethodChangeMessage = signInMethodChangeErrorMessage(code);
  if (signInMethodChangeMessage) {
    return signInMethodChangeMessage;
  }
  if (Object.hasOwn(CONNECT_ERROR_MESSAGES, code)) {
    return CONNECT_ERROR_MESSAGES[code];
  }
  return sharedAuthErrorMessage(code) ?? fallbackMessage;
}

/** The email claim, or the issuer-scoped subject when the token has no email. */
function connectionIdentity(status: OpenAiChatGptStatus, fallbackLabel: string): string {
  return status.email ?? status.subject ?? fallbackLabel;
}

function DisconnectAction({
  copy,
  onDisconnect,
  isDisconnecting,
}: Pick<ChatGptConnectionCardViewProps, 'copy' | 'onDisconnect' | 'isDisconnecting'>) {
  return (
    <Button
      variant="outline"
      size="sm"
      className={CARD_ACTION_CLASS}
      onClick={onDisconnect}
      disabled={isDisconnecting}
    >
      {isDisconnecting ? copy.disconnectingLabel : copy.disconnectLabel}
    </Button>
  );
}

function ConnectAction({
  label,
  copy,
  onConnect,
  isConnecting,
  className = connectionActionClass,
}: Pick<ChatGptConnectionCardViewProps, 'copy' | 'onConnect' | 'isConnecting'> & {
  label: string;
  className?: string;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      className={className}
      onClick={onConnect}
      disabled={isConnecting}
    >
      {isConnecting ? copy.connectingLabel : label}
    </Button>
  );
}

function ReconnectDisconnectActions({
  copy,
  onConnect,
  onDisconnect,
  isConnecting,
  isDisconnecting,
}: Pick<
  ChatGptConnectionCardViewProps,
  'copy' | 'onConnect' | 'onDisconnect' | 'isConnecting' | 'isDisconnecting'
>) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ConnectAction
        label={copy.reconnectLabel}
        copy={copy}
        onConnect={onConnect}
        isConnecting={isConnecting}
        className={CARD_ACTION_CLASS}
      />
      <DisconnectAction copy={copy} onDisconnect={onDisconnect} isDisconnecting={isDisconnecting} />
    </div>
  );
}

function AuthErrorAlert({ code, copy }: { code: string; copy: ChatGptConnectionCardCopy }) {
  return (
    <Alert variant="destructive">
      <AlertDescription>
        {openAiChatGptAuthErrorMessage(code, copy.connectErrorMessage)}
      </AlertDescription>
    </Alert>
  );
}

function connectionContent({
  status,
  authErrorCode,
  hasLoadError,
  hasDisconnectError,
  onConnect,
  onDisconnect,
  onRetry,
  isConnecting,
  isDisconnecting,
  isOrganization,
  onEnabledChange,
  isUpdatingEnabled,
  copy,
}: ChatGptConnectionCardViewProps) {
  if (hasLoadError) {
    return {
      message: <p className="type-body text-muted-foreground">{copy.loadErrorMessage}</p>,
      actions: (
        <Button variant="outline" size="sm" className={CARD_ACTION_CLASS} onClick={onRetry}>
          {copy.tryAgainLabel}
        </Button>
      ),
    };
  }

  if (hasDisconnectError) {
    // A failed disconnect keeps the disconnect action so one more click
    // retries; the message replaces the identity line in the same body.
    return {
      message: <p className="type-body text-muted-foreground">{copy.disconnectErrorMessage}</p>,
      actions: (
        <DisconnectAction
          copy={copy}
          onDisconnect={onDisconnect}
          isDisconnecting={isDisconnecting}
        />
      ),
    };
  }

  if (authErrorCode && status?.state !== 'connected') {
    // A live connection keeps its own body and actions below; the returned
    // failure is shown beside it instead of replacing the connected state.
    const hasStoredConnection = status?.state === 'error' || status?.state === 'reconnect_required';
    return {
      message: <AuthErrorAlert code={authErrorCode} copy={copy} />,
      actions: hasStoredConnection ? (
        <ReconnectDisconnectActions
          copy={copy}
          onConnect={onConnect}
          onDisconnect={onDisconnect}
          isConnecting={isConnecting}
          isDisconnecting={isDisconnecting}
        />
      ) : (
        <ConnectAction
          label={copy.tryAgainLabel}
          copy={copy}
          onConnect={onConnect}
          isConnecting={isConnecting}
        />
      ),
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
    const showScopeNote = !copy.showScopeNoteWhenOrganization || Boolean(isOrganization);
    return {
      message: (
        <>
          {authErrorCode ? <AuthErrorAlert code={authErrorCode} copy={copy} /> : null}
          <div className="type-body text-muted-foreground space-y-1">
            <p>
              Connected as {connectionIdentity(status, copy.fallbackIdentityLabel)}
              {copy.showConnectedDate && status.connectedAt ? (
                <span> since {formatByokDate(status.connectedAt)}</span>
              ) : null}
            </p>
            {showScopeNote ? <p>{copy.scopeNote}</p> : null}
            {enabled ? null : <p>{copy.turnedOffNote}</p>}
          </div>
        </>
      ),
      links: <ChatGptUsageLinkView compact />,
      actions: (
        <div className="flex flex-wrap items-center gap-4">
          <ChatGptEnabledSwitch
            enabled={enabled}
            isUpdating={isUpdatingEnabled}
            onEnabledChange={onEnabledChange}
          />
          <DisconnectAction
            copy={copy}
            onDisconnect={onDisconnect}
            isDisconnecting={isDisconnecting}
          />
        </div>
      ),
    };
  }

  if (status.state === 'error' || status.state === 'reconnect_required') {
    // Both states mean a stored connection exists but cannot be used, so both
    // carry the server's message and the same pair of actions.
    const fallbackMessage =
      status.state === 'reconnect_required'
        ? copy.fallbackReconnectRequiredMessage
        : copy.fallbackErrorMessage;
    return {
      message: (
        <p className="type-body text-muted-foreground">{status.errorMessage ?? fallbackMessage}</p>
      ),
      actions: (
        <ReconnectDisconnectActions
          copy={copy}
          onConnect={onConnect}
          onDisconnect={onDisconnect}
          isConnecting={isConnecting}
          isDisconnecting={isDisconnecting}
        />
      ),
    };
  }

  const description =
    copy.showScopeNoteWhenOrganization && isOrganization ? copy.scopeNote : copy.description;
  return {
    message: <p className="type-body text-muted-foreground">{description}</p>,
    actions: (
      <ConnectAction
        label={copy.connectLabel}
        copy={copy}
        onConnect={onConnect}
        isConnecting={isConnecting}
      />
    ),
  };
}

function CardIndicator({ status, copy }: Pick<ChatGptConnectionCardViewProps, 'status' | 'copy'>) {
  if (!status) {
    return null;
  }
  if (status.state === 'connected') {
    return status.enabled === false ? (
      <Badge variant="beta">{CHATGPT_TURNED_OFF_BADGE_LABEL}</Badge>
    ) : (
      <Badge variant="new">{copy.connectedLabel}</Badge>
    );
  }
  if (status.state === 'error' || status.state === 'reconnect_required') {
    return <Badge variant="destructive">{copy.reconnectBadgeLabel}</Badge>;
  }
  return null;
}

/** The card in every state; the container below wires it to tRPC and OAuth. */
export function ChatGptConnectionCardView(props: ChatGptConnectionCardViewProps) {
  const content = connectionContent(props);
  return (
    <>
      <ByokConnectionRow
        connection="chatgpt"
        title={props.copy.title}
        badge={<CardIndicator status={props.status} copy={props.copy} />}
        actions={content.actions}
        links={content.links}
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

export type ChatGptConnectionCardStateMachineProps = {
  variant: ChatGptConnectionCardVariant;
  organizationId?: string;
  codeChallenge: SignInMethodChallenge | null;
  onCodeChallengeChange: (challenge: SignInMethodChallenge | null) => void;
  copy: ChatGptConnectionCardCopy;
};

function ChatGptConnectionCardConnected({
  variant,
  organizationId,
  codeChallenge,
  onCodeChallengeChange,
  copy,
}: ChatGptConnectionCardStateMachineProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const router = useRouter();
  const searchParams = useSearchParams();
  const errorParam = openAiChatGptErrorParam(variant);
  const openaiError = searchParams.get(errorParam);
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

  const isSharedServices = variant === 'shared_services';
  const ownerInput = isSharedServices
    ? { organizationId: organizationId as string, scope: 'shared_services' as const }
    : organizationId
      ? { organizationId }
      : {};

  // Show the returned error once, then strip it from the URL so a refresh does
  // not repeat the message.
  useEffect(() => {
    if (!openaiError) return;
    setAuthErrorCode(openaiError);
    router.replace(
      stripSearchParam(openAiChatGptByokPath(organizationId), searchParams, errorParam)
    );
  }, [openaiError, organizationId, router, searchParams, errorParam]);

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
        toast.error(copy.setEnabledErrorMessage);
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
    // A retry starts from a clean state so the failure copy never overlaps the
    // new attempt.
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
          ...(isSharedServices ? { chatGptScope: 'shared_services' as const } : {}),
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
      <ChatGptConnectionCardView
        copy={copy}
        status={statusQuery.data}
        authErrorCode={authErrorCode}
        hasLoadError={statusQuery.isError}
        hasDisconnectError={hasDisconnectError}
        onConnect={handleConnect}
        onDisconnect={handleDisconnect}
        onRetry={() => void statusQuery.refetch()}
        isConnecting={isConnecting}
        isDisconnecting={disconnectMutation.isPending}
        isOrganization={Boolean(organizationId)}
        onEnabledChange={enabled => setEnabledMutation.mutate({ ...ownerInput, enabled })}
        isUpdatingEnabled={setEnabledMutation.isPending}
        isUsageLimitDismissed={
          statusQuery.data?.usageLimit?.reachedAt === dismissedUsageLimitReachedAt
        }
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

export type ChatGptConnectionCardProps = ChatGptConnectionCardStateMachineProps;

/**
 * The card with its Suspense boundary. `useSearchParams` needs one; the
 * fallback is the card's own loading state.
 */
export function ChatGptConnectionCard(props: ChatGptConnectionCardProps) {
  return (
    <Suspense
      fallback={
        <ChatGptConnectionCardView
          status={undefined}
          copy={props.copy}
          isOrganization={Boolean(props.organizationId)}
        />
      }
    >
      <ChatGptConnectionCardConnected {...props} />
    </Suspense>
  );
}
