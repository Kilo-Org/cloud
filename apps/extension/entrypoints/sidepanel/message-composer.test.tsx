/* eslint-disable capitalized-comments, id-length, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, jest/no-conditional-expect, jest/no-conditional-in-test, max-lines, no-unused-expressions, sort-keys, vitest/prefer-import-in-mock, vitest/prefer-called-times -- test fixture constraints */
/* eslint-disable import/first */
// @vitest-environment jsdom

import { createElement } from 'react';
import { Provider, createStore } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { draftAtomFamily, queuedMessageAtomFamily } from './agent-chat-atoms';
import { MessageComposer } from './message-composer';

const draftStorage = vi.hoisted(() => ({
  flushStoredDrafts: vi.fn(async () => {}),
  persistDraft: vi.fn(),
  schedulePersistDraft: vi.fn(),
}));

vi.mock('./agent-draft-storage', () => draftStorage);

const resetDraftStorageMocks = () => {
  draftStorage.flushStoredDrafts.mockClear();
  draftStorage.persistDraft.mockClear();
  draftStorage.schedulePersistDraft.mockClear();
};

interface ComposerProps {
  readonly activeConversationId?: string;
  readonly blockedReason?: string;
  readonly isRunning: boolean;
  readonly mode?: 'dangerous' | 'safe';
  readonly onSubmit?: () => void;
}

const createComposerElement = (store: ReturnType<typeof createStore>, props: ComposerProps) =>
  createElement(
    Provider,
    { store },
    createElement(MessageComposer, {
      activeConversationId: props.activeConversationId ?? 'conversation-1',
      blockedReason: props.blockedReason,
      canSend: true,
      isHydrated: true,
      isRunning: props.isRunning,
      mode: props.mode ?? 'safe',
      onStop: vi.fn(),
      onSubmit: props.onSubmit ?? vi.fn(),
    })
  );

const renderComposer = (store: ReturnType<typeof createStore>, props: ComposerProps) =>
  render(createComposerElement(store, props));

describe('message composer queue', () => {
  it('shows Stop and the queueing placeholder while a run is active', () => {
    const store = createStore();
    const { getByLabelText, getByRole } = renderComposer(store, { isRunning: true });

    expect(getByRole('button', { name: 'Stop' })).toBeDefined();
    const textarea = getByLabelText('Message agent');
    if (textarea instanceof HTMLTextAreaElement) {
      expect(textarea.placeholder).toBe('Queue a message for the next turn...');
    }
  });

  it('calls onSubmit when Enter is pressed during a run', () => {
    const store = createStore();
    const onSubmit = vi.fn();
    const { getByLabelText } = renderComposer(store, { isRunning: true, onSubmit });

    const textarea = getByLabelText('Message agent');
    fireEvent.change(textarea, { target: { value: 'queued text' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it('renders and cancels a queued message', () => {
    const store = createStore();
    store.set(queuedMessageAtomFamily('conversation-1'), 'queued text');
    const { getByRole, getByText } = renderComposer(store, { isRunning: true });

    expect(getByText('Queued: queued text')).toBeDefined();
    const cancelButton = getByRole('button', { name: 'Cancel queued message' });
    if (cancelButton instanceof HTMLButtonElement) {
      cancelButton.click();
    }

    expect(store.get(queuedMessageAtomFamily('conversation-1'))).toBeUndefined();
  });

  it('disables Send message when the draft is empty and no run is active', () => {
    const store = createStore();
    const { getByRole } = renderComposer(store, { isRunning: false });

    const sendButton = getByRole('button', { name: 'Send message' });
    if (sendButton instanceof HTMLButtonElement) {
      expect(sendButton.disabled).toBe(true);
    }
  });
});

describe('message composer draft persistence', () => {
  it('schedules debounced persistence while typing and flushes on blur', () => {
    resetDraftStorageMocks();
    const store = createStore();
    const { getByLabelText } = renderComposer(store, { isRunning: false });
    const textarea = getByLabelText('Message agent');

    fireEvent.change(textarea, { target: { value: 'h' } });
    fireEvent.change(textarea, { target: { value: 'hi' } });

    expect(store.get(draftAtomFamily('conversation-1'))).toBe('hi');
    expect(draftStorage.schedulePersistDraft).toHaveBeenLastCalledWith('conversation-1', 'hi');
    expect(draftStorage.persistDraft).not.toHaveBeenCalled();
    expect(draftStorage.flushStoredDrafts).not.toHaveBeenCalled();

    fireEvent.blur(textarea);

    expect(draftStorage.flushStoredDrafts).toHaveBeenCalledOnce();
  });

  it('flushes pending drafts when the document becomes hidden', () => {
    resetDraftStorageMocks();
    const store = createStore();
    renderComposer(store, { isRunning: false });

    document.dispatchEvent(new Event('visibilitychange'));
    expect(draftStorage.flushStoredDrafts).not.toHaveBeenCalled();

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    try {
      document.dispatchEvent(new Event('visibilitychange'));
      expect(draftStorage.flushStoredDrafts).toHaveBeenCalledOnce();
    } finally {
      Reflect.deleteProperty(document, 'visibilityState');
    }
  });

  it('flushes pending drafts on pagehide', () => {
    resetDraftStorageMocks();
    const store = createStore();
    renderComposer(store, { isRunning: false });

    globalThis.dispatchEvent(new Event('pagehide'));

    expect(draftStorage.flushStoredDrafts).toHaveBeenCalledOnce();
  });

  it('flushes pending drafts when the composer unmounts', () => {
    resetDraftStorageMocks();
    const store = createStore();
    const { unmount } = renderComposer(store, { isRunning: false });

    unmount();

    expect(draftStorage.flushStoredDrafts).toHaveBeenCalledOnce();
  });

  it('flushes pending drafts when the active conversation changes', () => {
    resetDraftStorageMocks();
    const store = createStore();
    const { rerender } = render(
      createComposerElement(store, { activeConversationId: 'conversation-1', isRunning: false })
    );

    expect(draftStorage.flushStoredDrafts).not.toHaveBeenCalled();

    rerender(
      createComposerElement(store, { activeConversationId: 'conversation-2', isRunning: false })
    );

    expect(draftStorage.flushStoredDrafts).toHaveBeenCalledOnce();
  });
});

describe('message composer mode and send blockers', () => {
  it('calls out dangerous mode and says the agent can act on the page', () => {
    const store = createStore();
    const { getByLabelText, getByText } = renderComposer(store, {
      isRunning: false,
      mode: 'dangerous',
    });

    expect(getByText('Dangerous mode')).toBeDefined();

    const textarea = getByLabelText('Message agent');
    if (textarea instanceof HTMLTextAreaElement) {
      expect(textarea.placeholder).toBe('Ask Kilo to act on this page...');
    }
  });

  it('shows no dangerous notice in safe mode', () => {
    const store = createStore();
    const { queryByText } = renderComposer(store, { isRunning: false });

    expect(queryByText('Dangerous mode')).toBeNull();
  });

  it('shows why sending is blocked', () => {
    const store = createStore();
    const { getByText } = renderComposer(store, {
      blockedReason: 'Pick a tab to send a message.',
      isRunning: false,
    });

    expect(getByText('Pick a tab to send a message.')).toBeDefined();
  });
});
