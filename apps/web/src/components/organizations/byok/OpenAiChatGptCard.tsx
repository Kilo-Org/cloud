'use client';

import React, { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { ByokConnectionRow, connectionActionClass } from './ByokConnections';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import {
  OPENAI_CHATGPT_ERROR_PARAM,
  openAiChatGptByokPath,
  startOpenAiChatGptConnect,
  stripSearchParam,
} from '@/lib/auth/openai/connect';
import { formatByokDate } from '@/lib/byok/format-date';
import type { OpenAiChatGptStatus } from '@/lib/openai-chatgpt/status';
import { ChatGptUsageLinkView } from '@/components/chatgpt/ChatGptUsageLinkView';
import { ChatGptUsageLimitDialog } from '@/components/chatgpt/ChatGptUsageLimitDialog';
import {
  CHATGPT_TURNED_OFF_BADGE_LABEL,
  ChatGptEnabledSwitch,
} from '@/components/chatgpt/ChatGptEnabledSwitch';
import { toast } from 'sonner';
import { signInMethodChangeErrorMessage } from '@/lib/auth/sign-in-method-change-codes';
import {
  SignInMethodCodeDialog,
  type SignInMethodChallenge,
} from '@/components/profile/SignInMethodCodeDialog';

/**
 * The BYOK entry for a delegated "Sign in with ChatGPT" connection. It is not a
 * pasted API key: the person connects with one click and disconnects with one
 * click, and the state is always visible on the card itself.
 */

/** Reads only the personal card's OAuth error parameter (legacy fallback). */
export function openAiChatGptCardErrorCode(searchParams: Pick<URLSearchParams, 'get'>) {
  return searchParams.get(OPENAI_CHATGPT_ERROR_PARAM);
}

/** Clears only the personal card's OAuth error parameter from the URL. */
export function openAiChatGptCardClearErrorPath(
  organizationId: string | undefined,
  searchParams: Pick<URLSearchParams, 'toString'>
): string {
  return stripSearchParam(
    openAiChatGptByokPath(organizationId),
    searchParams,
    OPENAI_CHATGPT_ERROR_PARAM
  );
}

/**
 * The card title names the connection, not the provider: the BYOK key list
 * below this card offers a pasted 'OpenAI API key' entry, so a bare 'OpenAI'
 * here would read as the same thing twice on one page.
 */
const CARD_TITLE = 'Your ChatGPT subscription';

const CONNECT_DESCRIPTION = 'Use your ChatGPT plan for OpenAI models. No API key needed.';
/**
 * The organization variant. The connection is personal, so the copy must not
 * read as an organization-wide setting that one member configures for everyone.
 */
const ORGANIZATION_SCOPE_NOTE =
  'For your requests only. Other members connect their own ChatGPT accounts.';
const CONNECT_LABEL = 'Sign in with ChatGPT';
const RECONNECT_LABEL = 'Reconnect with ChatGPT';
const TRY_AGAIN_LABEL = 'Try again';
const DISCONNECT_LABEL = 'Disconnect';
/**
 * Pending labels. The connect round-trip leaves the app for OpenAI, so the
 * button stays in its busy state until the browser navigates (or the attempt
 * fails) instead of returning to its idle label while the redirect is in
 * flight. Same shape as the canonical Linear card's
 * 'Loading...'/'Disconnecting...' pair.
 */
const CONNECTING_LABEL = 'Redirecting to ChatGPT...';
const DISCONNECTING_LABEL = 'Disconnecting...';
const CONNECTED_LABEL = 'Connected';
const RECONNECT_BADGE_LABEL = 'Needs reconnect';
const FALLBACK_ERROR_MESSAGE = 'Your ChatGPT connection is not available. Reconnect to continue.';
const FALLBACK_IDENTITY_LABEL = 'your ChatGPT account';
const LOAD_ERROR_MESSAGE = "We couldn't load your ChatGPT connection. Try again.";
const DISCONNECT_ERROR_MESSAGE = "We couldn't disconnect ChatGPT. Try again.";
const TURNED_OFF_NOTE =
  'Turned off. Requests do not use this ChatGPT subscription until you turn it back on.';
const SET_ENABLED_ERROR_MESSAGE = "We couldn't update your ChatGPT connection. Try again.";

const CARD_ACTION_CLASS = 'pointer-coarse:min-h-11';

/** The declined/failed authorization copy, keyed by the returned error code. */
function openAiChatGptAuthErrorMessage(code: string): string {
  // A refused connect start (no browser session, or a missing or wrong emailed
  // code) or callback (single sign-on required) names what the person can do
  // about it.
  const signInMethodChangeMessage = signInMethodChangeErrorMessage(code);
  if (signInMethodChangeMessage) {
    return signInMethodChangeMessage;
  }
  if (code === 'access_denied') {
    return 'ChatGPT was not connected. Try again.';
  }
  // A `TURNSTILE_REQUIRED` code is the expired linking session: the person took
  // too long on the OpenAI consent screen and the callback fell back to the
  // plain sign-in gate. Name the timeout instead of the generic connect failure.
  if (code === 'TURNSTILE_REQUIRED') {
    return 'ChatGPT was not connected in time. Try again.';
  }
  return "We couldn't connect ChatGPT. Try again.";
}

/** The email claim, or the issuer-scoped subject when the token has no email. */
function connectionIdentity(status: OpenAiChatGptStatus): string {
  return status.email ?? status.subject ?? FALLBACK_IDENTITY_LABEL;
}

export type OpenAiChatGptCardViewProps = {
  /** `undefined` while the status query is loading. */
  status: OpenAiChatGptStatus | undefined;
  /** A returned `openai_error` replaces the message but keeps the stored connection's actions. */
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
  /** Organization scope: the connection is the member's own, not the organization's. */
  isOrganization?: boolean;
  /** The recorded plan limit is dismissed: the card stops showing the message. */
  isUsageLimitDismissed?: boolean;
  onDismissUsageLimit?: () => void;
  /** Turns the connected connection on or off without disconnecting it. */
  onEnabledChange?: (enabled: boolean) => void;
  isUpdatingEnabled?: boolean;
};

function CardIndicator({ status }: Pick<OpenAiChatGptCardViewProps, 'status'>) {
  if (!status) {
    return null;
  }
  if (status.state === 'connected') {
    return status.enabled === false ? (
      <Badge variant="beta">{CHATGPT_TURNED_OFF_BADGE_LABEL}</Badge>
    ) : (
      <Badge variant="new">{CONNECTED_LABEL}</Badge>
    );
  }
  if (status.state === 'error') {
    return <Badge variant="destructive">{RECONNECT_BADGE_LABEL}</Badge>;
  }
  return null;
}

function AuthErrorAlert({ code }: { code: string }) {
  return (
    <Alert variant="destructive">
      <AlertDescription>{openAiChatGptAuthErrorMessage(code)}</AlertDescription>
    </Alert>
  );
}

/**
 * The expired/failed connection's pair of actions: reconnect in place, or
 * remove the stored connection. Shared with the returned-failure body so a
 * declined reconnect keeps both controls instead of collapsing to a bare
 * retry.
 */
function ReconnectDisconnectActions({
  onConnect,
  onDisconnect,
  isConnecting,
  isDisconnecting,
}: Pick<
  OpenAiChatGptCardViewProps,
  'onConnect' | 'onDisconnect' | 'isConnecting' | 'isDisconnecting'
>) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="outline"
        size="sm"
        className={CARD_ACTION_CLASS}
        onClick={onConnect}
        disabled={isConnecting}
      >
        {isConnecting ? CONNECTING_LABEL : RECONNECT_LABEL}
      </Button>
      <Button
        variant="outline"
        size="sm"
        className={CARD_ACTION_CLASS}
        onClick={onDisconnect}
        disabled={isDisconnecting}
      >
        {isDisconnecting ? DISCONNECTING_LABEL : DISCONNECT_LABEL}
      </Button>
    </div>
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
}: OpenAiChatGptCardViewProps) {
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

  if (hasDisconnectError) {
    // A failed disconnect keeps the disconnect action so one more click
    // retries; the message replaces the identity line in the same body.
    return {
      message: <p className="type-body text-muted-foreground">{DISCONNECT_ERROR_MESSAGE}</p>,
      actions: (
        <Button
          variant="outline"
          size="sm"
          className={CARD_ACTION_CLASS}
          onClick={onDisconnect}
          disabled={isDisconnecting}
        >
          {isDisconnecting ? DISCONNECTING_LABEL : DISCONNECT_LABEL}
        </Button>
      ),
    };
  }

  if (authErrorCode && status?.state !== 'connected') {
    // A declined reconnect still needs both actions. A live connection needs no retry.
    return {
      message: <AuthErrorAlert code={authErrorCode} />,
      actions:
        status?.state === 'error' ? (
          <ReconnectDisconnectActions
            onConnect={onConnect}
            onDisconnect={onDisconnect}
            isConnecting={isConnecting}
            isDisconnecting={isDisconnecting}
          />
        ) : (
          <Button
            variant="outline"
            size="sm"
            className={CARD_ACTION_CLASS}
            onClick={onConnect}
            disabled={isConnecting}
          >
            {isConnecting ? CONNECTING_LABEL : TRY_AGAIN_LABEL}
          </Button>
        ),
    };
  }

  if (!status) {
    return {
      message: <Skeleton className="h-5 w-full max-w-80" />,
      actions: <Skeleton className="h-8 w-40" />,
    };
  }

  if (status.state === 'disconnected') {
    // The plain connect state. A returned or local connect failure takes the
    // branch above, so this body is only reached without an error code.
    // This card never receives `reconnect_required`: only the organization's
    // shared-services owner scope produces that state, and this card manages
    // the caller's own connection.
    return {
      message: (
        <p className="type-body text-muted-foreground">
          {isOrganization ? ORGANIZATION_SCOPE_NOTE : CONNECT_DESCRIPTION}
        </p>
      ),
      actions: (
        <Button
          variant="outline"
          size="sm"
          className={connectionActionClass}
          onClick={onConnect}
          disabled={isConnecting}
        >
          {isConnecting ? CONNECTING_LABEL : CONNECT_LABEL}
        </Button>
      ),
    };
  }

  if (status.state === 'connected') {
    const enabled = status.enabled !== false;
    return {
      message: (
        <div className="type-body text-muted-foreground space-y-1">
          <p>
            Connected as {connectionIdentity(status)}
            {status.connectedAt ? <span> since {formatByokDate(status.connectedAt)}</span> : null}
          </p>
          {isOrganization && <p>{ORGANIZATION_SCOPE_NOTE}</p>}
          {!enabled && <p>{TURNED_OFF_NOTE}</p>}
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
          <Button
            variant="outline"
            size="sm"
            className={CARD_ACTION_CLASS}
            onClick={onDisconnect}
            disabled={isDisconnecting}
          >
            {isDisconnecting ? DISCONNECTING_LABEL : DISCONNECT_LABEL}
          </Button>
        </div>
      ),
    };
  }

  // Expired or otherwise failed connection: the stored message says what
  // happened, reconnecting is the way out, and disconnect stays available so a
  // stored connection can always be removed in one click.
  return {
    message: (
      <p className="type-body text-muted-foreground">
        {status.errorMessage ?? FALLBACK_ERROR_MESSAGE}
      </p>
    ),
    actions: (
      <ReconnectDisconnectActions
        onConnect={onConnect}
        onDisconnect={onDisconnect}
        isConnecting={isConnecting}
        isDisconnecting={isDisconnecting}
      />
    ),
  };
}

/** The card in every state; the container below wires it to tRPC and OAuth. */
export function OpenAiChatGptCardView(props: OpenAiChatGptCardViewProps) {
  const content = connectionContent(props);
  return (
    <>
      <ByokConnectionRow
        connection="chatgpt"
        title={CARD_TITLE}
        badge={<CardIndicator status={props.status} />}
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

function OpenAiChatGptCardConnected({
  organizationId,
  codeChallenge,
  onCodeChallengeChange,
}: OpenAiChatGptCardProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const router = useRouter();
  const searchParams = useSearchParams();
  const openaiError = openAiChatGptCardErrorCode(searchParams);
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

  const ownerInput = organizationId ? { organizationId } : {};

  // Show the returned error once, then strip it from the URL so a refresh does
  // not repeat the message.
  useEffect(() => {
    if (!openaiError) return;
    setAuthErrorCode(openaiError);
    router.replace(openAiChatGptCardClearErrorPath(organizationId, searchParams));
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

  const handleRetryLoad = () => {
    void statusQuery.refetch();
  };

  return (
    <>
      <OpenAiChatGptCardView
        status={statusQuery.data}
        authErrorCode={authErrorCode}
        hasLoadError={statusQuery.isError}
        hasDisconnectError={hasDisconnectError}
        onConnect={handleConnect}
        onDisconnect={handleDisconnect}
        onRetry={handleRetryLoad}
        isConnecting={isConnecting}
        isDisconnecting={disconnectMutation.isPending}
        onEnabledChange={enabled => setEnabledMutation.mutate({ ...ownerInput, enabled })}
        isUpdatingEnabled={setEnabledMutation.isPending}
        isOrganization={Boolean(organizationId)}
        isUsageLimitDismissed={
          statusQuery.data?.usageLimit?.reachedAt === dismissedUsageLimitReachedAt
        }
        onDismissUsageLimit={() => {
          setDismissedUsageLimitReachedAt(statusQuery.data?.usageLimit?.reachedAt ?? null);
        }}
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

type OpenAiChatGptCardProps = {
  organizationId?: string;
  /**
   * The page's last requested sign-in method code. The server keeps one live
   * code per account, so every card on a page that asks for one shares it.
   */
  codeChallenge: SignInMethodChallenge | null;
  onCodeChallengeChange: (challenge: SignInMethodChallenge | null) => void;
};

export function OpenAiChatGptCard(props: OpenAiChatGptCardProps) {
  // `useSearchParams` needs a Suspense boundary; the fallback is the card's own
  // loading state.
  return (
    <Suspense
      fallback={
        <OpenAiChatGptCardView status={undefined} isOrganization={Boolean(props.organizationId)} />
      }
    >
      <OpenAiChatGptCardConnected {...props} />
    </Suspense>
  );
}
