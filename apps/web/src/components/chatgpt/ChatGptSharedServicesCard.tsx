'use client';
import * as React from 'react';
import { Suspense } from 'react';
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
import type { OpenAiChatGptStatus } from '@/lib/openai-chatgpt/status';
import {
  SignInMethodCodeDialog,
  type SignInMethodChallenge,
} from '@/components/profile/SignInMethodCodeDialog';
import {
  chatGptAuthErrorMessage,
  resolveChatGptConnectionBodyState,
  useChatGptConnection,
} from './useChatGptConnection';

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
        actions: <DisconnectAction onDisconnect={onDisconnect} isDisconnecting={isDisconnecting} />,
      };

    case 'auth_error':
      return {
        message: (
          <p className="type-body text-muted-foreground">
            {chatGptAuthErrorMessage(bodyState.code, CONNECT_ERROR_MESSAGE)}
          </p>
        ),
        actions: bodyState.hasStoredConnection ? (
          <div className="flex flex-wrap items-center gap-2">
            <ConnectAction
              label={RECONNECT_LABEL}
              onConnect={onConnect}
              isConnecting={isConnecting}
            />
            <DisconnectAction onDisconnect={onDisconnect} isDisconnecting={isDisconnecting} />
          </div>
        ) : (
          <ConnectAction
            label={TRY_AGAIN_LABEL}
            onConnect={onConnect}
            isConnecting={isConnecting}
          />
        ),
      };

    case 'loading':
      return {
        message: <Skeleton className="h-5 w-full max-w-80" />,
        actions: <Skeleton className="h-8 w-40" />,
      };

    case 'connected': {
      const connectedStatus = bodyState.status;
      const enabled = connectedStatus.enabled !== false;
      return {
        message: (
          <div className="type-body text-muted-foreground space-y-1">
            <p>Connected as {connectionIdentity(connectedStatus)}</p>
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

    case 'needs_reconnect': {
      const fallbackMessage =
        bodyState.status.state === 'reconnect_required'
          ? FALLBACK_RECONNECT_REQUIRED_MESSAGE
          : FALLBACK_ERROR_MESSAGE;
      return {
        message: (
          <p className="type-body text-muted-foreground">
            {bodyState.status.errorMessage ?? fallbackMessage}
          </p>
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

    case 'disconnected':
      return {
        message: <p className="type-body text-muted-foreground">{DESCRIPTION}</p>,
        actions: (
          <ConnectAction label={CONNECT_LABEL} onConnect={onConnect} isConnecting={isConnecting} />
        ),
      };
  }
}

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

type ChatGptSharedServicesCardProps = {
  organizationId: string;
  codeChallenge: SignInMethodChallenge | null;
  onCodeChallengeChange: (challenge: SignInMethodChallenge | null) => void;
};

function ChatGptSharedServicesCardConnected({
  organizationId,
  codeChallenge,
  onCodeChallengeChange,
}: ChatGptSharedServicesCardProps) {
  const connection = useChatGptConnection({
    organizationId,
    scope: 'shared_services',
    setEnabledErrorMessage: SET_ENABLED_ERROR_MESSAGE,
  });

  return (
    <>
      <ChatGptSharedServicesCardView
        status={connection.status}
        authErrorCode={connection.authErrorCode}
        hasLoadError={connection.hasLoadError}
        hasDisconnectError={connection.hasDisconnectError}
        isConnecting={connection.isConnecting}
        isDisconnecting={connection.isDisconnecting}
        onEnabledChange={connection.onEnabledChange}
        isUpdatingEnabled={connection.isUpdatingEnabled}
        isUsageLimitDismissed={connection.isUsageLimitDismissed}
        onConnect={connection.onConnect}
        onDisconnect={connection.onDisconnect}
        onRetry={connection.onRetry}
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

export function ChatGptSharedServicesCard(props: ChatGptSharedServicesCardProps) {
  return (
    <Suspense fallback={<ChatGptSharedServicesCardView status={undefined} />}>
      <ChatGptSharedServicesCardConnected {...props} />
    </Suspense>
  );
}
