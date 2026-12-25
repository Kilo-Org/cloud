'use client';

import * as React from 'react';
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
 * The BYOK entry for a delegated "Sign in with ChatGPT" connection. It is not a
 * pasted API key: the person connects with one click and disconnects with one
 * click, and the state is always visible on the card itself.
 */

const COPY: ChatGptConnectionCardCopy = {
  // The card title names the connection, not the provider: the BYOK key list
  // below this card offers a pasted 'OpenAI API key' entry, so a bare 'OpenAI'
  // here would read as the same thing twice on one page.
  title: 'Your ChatGPT subscription',
  description: 'Use your ChatGPT plan for OpenAI models. No API key needed.',
  // The organization variant. The connection is personal, so the copy must not
  // read as an organization-wide setting that one member configures for everyone.
  scopeNote: 'For your requests only. Other members connect their own ChatGPT accounts.',
  showScopeNoteWhenOrganization: true,
  showConnectedDate: true,
  connectLabel: 'Sign in with ChatGPT',
  reconnectLabel: 'Reconnect with ChatGPT',
  tryAgainLabel: 'Try again',
  disconnectLabel: 'Disconnect',
  connectingLabel: 'Redirecting to ChatGPT...',
  disconnectingLabel: 'Disconnecting...',
  connectedLabel: 'Connected',
  reconnectBadgeLabel: 'Needs reconnect',
  fallbackIdentityLabel: 'your ChatGPT account',
  fallbackErrorMessage: 'Your ChatGPT connection is not available. Reconnect to continue.',
  fallbackReconnectRequiredMessage:
    'Your ChatGPT connection is not available. Reconnect to continue.',
  loadErrorMessage: "We couldn't load your ChatGPT connection. Try again.",
  connectErrorMessage: "We couldn't connect ChatGPT. Try again.",
  disconnectErrorMessage: "We couldn't disconnect ChatGPT. Try again.",
  turnedOffNote:
    'Turned off. Requests do not use this ChatGPT subscription until you turn it back on.',
  setEnabledErrorMessage: "We couldn't update your ChatGPT connection. Try again.",
};

/** Reads only the personal card's OAuth error parameter (legacy fallback). */
export function openAiChatGptCardErrorCode(searchParams: Pick<URLSearchParams, 'get'>) {
  return searchParams.get(openAiChatGptErrorParam('personal'));
}

/** Clears only the personal card's OAuth error parameter from the URL. */
export function openAiChatGptCardClearErrorPath(
  organizationId: string | undefined,
  searchParams: Pick<URLSearchParams, 'toString'>
): string {
  return stripSearchParam(
    openAiChatGptByokPath(organizationId),
    searchParams,
    openAiChatGptErrorParam('personal')
  );
}

export type OpenAiChatGptCardViewProps = Omit<ChatGptConnectionCardViewProps, 'copy'>;

/** The card in every state; the container below wires it to tRPC and OAuth. */
export function OpenAiChatGptCardView(props: OpenAiChatGptCardViewProps) {
  return <ChatGptConnectionCardView {...props} copy={COPY} />;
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
  return <ChatGptConnectionCard {...props} variant="personal" copy={COPY} />;
}
