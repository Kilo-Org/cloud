/* eslint-disable typescript-eslint/no-deprecated -- the DOM-free `test-renderer` mounts React trees under vitest (see src/test/render-with-providers.tsx) */
import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import ChatLayout from '@/app/(app)/(tabs)/(4_chat)/_layout';
import { renderWithProviders } from '@/test/render-with-providers';

import { AVAILABLE_MODELS_QUERY_PREFIX } from '@/lib/hooks/use-available-models';
import { CHAT_SUMMARY_QUERY_PREFIX, CHATS_QUERY_PREFIX } from './use-chat';

const captured = vi.hoisted(() => ({
  queryPrefixes: undefined as readonly (readonly unknown[])[] | undefined,
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
}));
vi.mock('@/lib/persist/encrypted-kv', () => ({
  encryptedDatabase: vi.fn(),
}));
vi.mock('@/lib/context-scope', () => ({
  getAuthenticatedOwner: () => null,
  subscribeAuthenticatedOwner: () => () => undefined,
}));
vi.mock('@/lib/hooks/use-restored-account-id', () => ({
  useRestoredAccountId: () => null,
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: null }),
}));
vi.mock('./registry', () => ({
  enterChat: vi.fn(),
  prepareChats: vi.fn(),
  releaseChat: vi.fn(),
  retryChat: vi.fn(),
  say: vi.fn(),
  startChat: vi.fn(),
  stopChat: vi.fn(),
}));
vi.mock('./pending', () => ({
  forgetQuestions: vi.fn(),
  titledByAsked: vi.fn(),
}));
vi.mock('expo-router', () => ({
  Stack: () => null,
}));
vi.mock('@/components/app-screen-layout', () => ({
  appSceneLayout: () => null,
}));
vi.mock('@/lib/tab-switch-input-gate', () => ({
  settleTabSwitchInput: () => undefined,
}));
vi.mock('@/components/tab-stack-error-boundary', () => ({
  TabStackErrorBoundary: ({
    queryPrefixes,
    children,
  }: {
    queryPrefixes: readonly (readonly unknown[])[];
    children: ReactNode;
  }) => {
    captured.queryPrefixes = queryPrefixes;
    return createElement('TabStackErrorBoundary', null, children);
  },
}));

describe('chat stack recovery', () => {
  it('refetches chats, chat summaries, and available models on retry', async () => {
    const { unmount } = await renderWithProviders(createElement(ChatLayout));

    expect(captured.queryPrefixes).toEqual([['chats'], ['chat-summary'], ['available-models']]);
    expect(captured.queryPrefixes).toEqual([
      CHATS_QUERY_PREFIX,
      CHAT_SUMMARY_QUERY_PREFIX,
      AVAILABLE_MODELS_QUERY_PREFIX,
    ]);
    unmount();
  });
});
