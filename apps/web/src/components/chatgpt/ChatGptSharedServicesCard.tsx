'use client';

import * as React from 'react';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { SignInMethodChallenge } from '@/components/profile/SignInMethodCodeDialog';
import {
  ChatGptConnectionCard,
  ChatGptConnectionCardView,
  type ChatGptConnectionCardCopy,
  type ChatGptConnectionCardViewProps,
} from '@/components/chatgpt/ChatGptConnectionCard';
import {
  openAiChatGptByokPath,
  openAiChatGptErrorParam,
  stripSearchParam,
} from '@/lib/auth/openai/connect';

/**
 * The organization's shared-services ChatGPT connection. It is one connection
 * per organization, it is not any member's own connection, and Kilo's shared
 * services (code reviews, the Slack bot) use it instead of
 * spending a member's plan.
 */

const COPY: ChatGptConnectionCardCopy = {
  title: 'ChatGPT for shared services',
  description: 'Use a separate ChatGPT account for code review and other shared services.',
  scopeNote:
    'Shared services in this organization use this account. It is not your own connection.',
  showScopeNoteWhenOrganization: false,
  showConnectedDate: false,
  connectLabel: 'Connect an OpenAI account',
  reconnectLabel: 'Reconnect',
  tryAgainLabel: 'Try again',
  disconnectLabel: 'Disconnect',
  connectingLabel: 'Redirecting to ChatGPT...',
  disconnectingLabel: 'Disconnecting...',
  connectedLabel: 'Connected',
  reconnectBadgeLabel: 'Needs reconnect',
  fallbackIdentityLabel: 'your ChatGPT account',
  fallbackErrorMessage:
    'The shared services ChatGPT connection is not available. Reconnect to continue.',
  fallbackReconnectRequiredMessage:
    'The account that connected the shared-services ChatGPT connection for this organization is no longer available. An organization owner or admin can reconnect it.',
  loadErrorMessage: "We couldn't load the shared services connection. Try again.",
  connectErrorMessage: "We couldn't connect the shared services account. Try again.",
  disconnectErrorMessage: "We couldn't disconnect the shared services connection. Try again.",
  turnedOffNote: 'Turned off. Shared services do not use this account until it is turned back on.',
  setEnabledErrorMessage: "We couldn't update the shared services connection. Try again.",
};

/**
 * The connection is an organization setting, so only a person who manages the
 * organization may connect, reconnect or disconnect it. Membership alone is not
 * enough, and the server enforces the same rule.
 */
export function canManageSharedServices(role: string | undefined): boolean {
  return canManageOrganization(role as OrganizationRole | undefined);
}

/** Reads only the shared-services card's OAuth error parameter. */
export function chatGptSharedServicesCardErrorCode(searchParams: Pick<URLSearchParams, 'get'>) {
  return searchParams.get(openAiChatGptErrorParam('shared_services'));
}

/** Clears only the shared-services card's OAuth error parameter from the URL. */
export function chatGptSharedServicesCardClearErrorPath(
  organizationId: string,
  searchParams: Pick<URLSearchParams, 'toString'>
): string {
  return stripSearchParam(
    openAiChatGptByokPath(organizationId),
    searchParams,
    openAiChatGptErrorParam('shared_services')
  );
}

export type ChatGptSharedServicesCardViewProps = Omit<ChatGptConnectionCardViewProps, 'copy'>;

/** The card in every state; the container below wires it to tRPC and OAuth. */
export function ChatGptSharedServicesCardView(props: ChatGptSharedServicesCardViewProps) {
  return <ChatGptConnectionCardView {...props} copy={COPY} />;
}

type ChatGptSharedServicesCardProps = {
  organizationId: string;
  /** The page's last requested sign-in method code; see `OpenAiChatGptCard`. */
  codeChallenge: SignInMethodChallenge | null;
  onCodeChallengeChange: (challenge: SignInMethodChallenge | null) => void;
};

/**
 * The card on the organization BYOK page. `useSearchParams` needs a Suspense
 * boundary; the fallback is the card's own loading state.
 */
export function ChatGptSharedServicesCard(props: ChatGptSharedServicesCardProps) {
  return <ChatGptConnectionCard {...props} variant="shared_services" copy={COPY} />;
}
