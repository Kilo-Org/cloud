'use client';

import React, { Suspense } from 'react';
import { ByokConnectionRow, connectionActionClass } from './ByokConnections';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { formatByokDate } from '@/lib/byok/format-date';
import type { OpenAiChatGptStatus } from '@/lib/openai-chatgpt/status';
import { ChatGptUsageLinkView } from '@/components/chatgpt/ChatGptUsageLinkView';
import { ChatGptUsageLimitDialog } from '@/components/chatgpt/ChatGptUsageLimitDialog';
import {
  CHATGPT_TURNED_OFF_BADGE_LABEL,
  ChatGptEnabledSwitch,
} from '@/components/chatgpt/ChatGptEnabledSwitch';
import {
  chatGptAuthErrorMessage,
  resolveChatGptConnectionBodyState,
  useChatGptConnection,
} from '@/components/chatgpt/useChatGptConnection';
import {
  SignInMethodCodeDialog,
  type SignInMethodChallenge,
} from '@/components/profile/SignInMethodCodeDialog';

/**
 * The BYOK entry for a delegated "Sign in with ChatGPT" connection. It is not a
 * pasted API key: the person connects with one click and disconnects with one
 * click, and the state is always visible on the card itself.
 */

/**
 * The card title names the connection, not the provider: the BYOK key list
 * below this card offers a pasted 'OpenAI API key' entry, so a bare 'OpenAI'
 * here would read as the same thing twice on one page.
 */
const CARD_TITLE = 'Your ChatGPT subscription';

const CONNECT_DESCRIPTION = 'Use your ChatGPT plan for OpenAI models. No API key needed.';
const ORGANIZATION_SCOPE_NOTE =
  'For your requests only. Other members connect their own ChatGPT accounts.';
const CONNECT_LABEL = 'Sign in with ChatGPT';
const RECONNECT_LABEL = 'Reconnect with ChatGPT';
const TRY_AGAIN_LABEL = 'Try again';
const DISCONNECT_LABEL = 'Disconnect';
const CONNECTING_LABEL = 'Redirecting to ChatGPT...';
const DISCONNECTING_LABEL = 'Disconnecting...';
const CONNECTED_LABEL = 'Connected';
const RECONNECT_BADGE_LABEL = 'Needs reconnect';
const FALLBACK_ERROR_MESSAGE = 'Your ChatGPT connection is not available. Reconnect to continue.';
const FALLBACK_IDENTITY_LABEL = 'your ChatGPT account';
const CONNECT_ERROR_MESSAGE = "We couldn't connect ChatGPT. Try again.";
const LOAD_ERROR_MESSAGE = "We couldn't load your ChatGPT connection. Try again.";
const DISCONNECT_ERROR_MESSAGE = "We couldn't disconnect ChatGPT. Try again.";
const TURNED_OFF_NOTE =
  'Turned off. Requests do not use this ChatGPT subscription until you turn it back on.';
const SET_ENABLED_ERROR_MESSAGE = "We couldn't update your ChatGPT connection. Try again.";

const CARD_ACTION_CLASS = 'pointer-coarse:min-h-11';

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
      <AlertDescription>{chatGptAuthErrorMessage(code, CONNECT_ERROR_MESSAGE)}</AlertDescription>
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
  const bodyState = resolveChatGptConnectionBodyState({
    status,
    hasLoadError,
    hasDisconnectError,
    authErrorCode,
  });

  switch (bodyState.kind) {
    case 'load_error':
      return {
        message: <p className="type-body text-muted-foreground">{LOAD_ERROR_MESSAGE}</p>,
        actions: (
          <Button variant="outline" size="sm" className={CARD_ACTION_CLASS} onClick={onRetry}>
            {TRY_AGAIN_LABEL}
          </Button>
        ),
      };

    case 'disconnect_error':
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

    case 'auth_error':
      return {
        message: <AuthErrorAlert code={bodyState.code} />,
        actions: bodyState.hasStoredConnection ? (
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

    case 'loading':
      return {
        message: <Skeleton className="h-5 w-full max-w-80" />,
        actions: <Skeleton className="h-8 w-40" />,
      };

    case 'disconnected':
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

    case 'connected': {
      const connectedStatus = bodyState.status;
      const enabled = connectedStatus.enabled !== false;
      return {
        message: (
          <div className="type-body text-muted-foreground space-y-1">
            <p>
              Connected as {connectionIdentity(connectedStatus)}
              {connectedStatus.connectedAt ? (
                <span> since {formatByokDate(connectedStatus.connectedAt)}</span>
              ) : null}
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

    case 'needs_reconnect':
      // Expired or otherwise failed connection: the stored message says what
      // happened, reconnecting is the way out, and disconnect stays available so a
      // stored connection can always be removed in one click.
      return {
        message: (
          <p className="type-body text-muted-foreground">
            {bodyState.status.errorMessage ?? FALLBACK_ERROR_MESSAGE}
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
}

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
  const connection = useChatGptConnection({
    organizationId,
    scope: 'personal',
    setEnabledErrorMessage: SET_ENABLED_ERROR_MESSAGE,
  });

  return (
    <>
      <OpenAiChatGptCardView
        status={connection.status}
        authErrorCode={connection.authErrorCode}
        hasLoadError={connection.hasLoadError}
        hasDisconnectError={connection.hasDisconnectError}
        onConnect={connection.onConnect}
        onDisconnect={connection.onDisconnect}
        onRetry={connection.onRetry}
        isConnecting={connection.isConnecting}
        isDisconnecting={connection.isDisconnecting}
        onEnabledChange={connection.onEnabledChange}
        isUpdatingEnabled={connection.isUpdatingEnabled}
        isOrganization={Boolean(organizationId)}
        isUsageLimitDismissed={connection.isUsageLimitDismissed}
        onDismissUsageLimit={connection.onDismissUsageLimit}
      />
      <SignInMethodCodeDialog
        change="link"
        provider="openai"
        challenge={codeChallenge}
        onChallengeChange={onCodeChallengeChange}
        {...connection.codeDialogProps}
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
