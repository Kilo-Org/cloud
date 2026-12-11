// Shared mount and query harness for the chat-composer-input-row mounted
// suites. This module is imported by the test files, whose hoisted vi.mock
// registrations are already in place when these imports evaluate; the split
// keeps each suite under the max-lines budget (same pattern as
// fixed-part-row.mounted.test-helpers.tsx).

import { createElement, Fragment } from 'react';
import { type SessionStatusIndicator as StatusIndicator } from '@kilocode/cloud-agent-sdk';
import { vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { ChatComposerInputRow } from './chat-composer-input-row';
import { SessionStatusIndicator } from './session-status-indicator';

type RenderProps = {
  canSend?: boolean;
  canRetryStop?: boolean;
  disabled?: boolean;
  hasSendableContent?: boolean;
  inputEditable: boolean;
  inputEmpty?: boolean;
  isStreaming?: boolean;
  onStop?: () => void;
  onSubmit?: () => void;
  placeholder?: string;
  returnSendsMessage?: boolean;
  sendDisabledReason?: string | null;
};

function makeProps(overrides: Partial<RenderProps> = {}) {
  return {
    attachmentsEnabled: false,
    canSend: false,
    disabled: false,
    hasSendableContent: false,
    inputAccessibilityDisabled: false,
    inputEditable: false,
    inputEmpty: true,
    inputRef: { current: null },
    isSending: false,
    isStreaming: false,
    maxInputHeight: 120,
    measureHeight: 40,
    onAddAttachment: () => undefined,
    onChangeText: () => undefined,
    onInputBlur: () => undefined,
    onInputFocus: () => undefined,
    onInputLayout: () => undefined,
    onInputContentSizeChange: () => undefined,
    onInsertNewline: () => undefined,
    onSelectionChange: () => undefined,
    onStop: () => undefined,
    onSubmit: () => undefined,
    onToggleVoice: () => undefined,
    paperclipDisabled: false,
    // `check:i18n` lints this tree with .oxlintrc.i18n.json, whose test-location
    // list is narrower, so this rule still applies to this file there.
    // oxlint-disable-next-line no-literal-copy/no-literal-copy -- the placeholder is fixture input for the row; no test reads it
    placeholder: 'Message the agent',
    returnSendsMessage: false,
    textInputStyle: {},
    voiceDisabled: false,
    voiceInputStatus: 'idle' as const,
    ...overrides,
  };
}

export function findTextInput(
  root: TestRenderer.ReactTestInstance
): TestRenderer.ReactTestInstance {
  return root.find(node => typeof node.type === 'string' && (node.type as string) === 'TextInput');
}

export function findAllByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

export function findByAccessibilityLabel(
  root: TestRenderer.ReactTestInstance,
  label: string
): TestRenderer.ReactTestInstance | null {
  const matches = root.findAll(
    node => typeof node.type === 'string' && node.props.accessibilityLabel === label
  );
  return matches[0] ?? null;
}

export async function renderRow(
  props: RenderProps,
  indicator?: StatusIndicator
): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(
      createElement(
        Fragment,
        null,
        indicator ? createElement(SessionStatusIndicator, { indicator }) : null,
        createElement(ChatComposerInputRow, makeProps(props))
      )
    );
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

/**
 * Mount the row after `platformOS` changed, so a module-level constant that
 * reads the platform is resolved again. Only the row is re-imported: the
 * persisted `vi.mock('react-native')` factory is cached, so `doMock`
 * re-registers it for the fresh module graph and `resetModules` clears that
 * graph. The import cannot be static because it must resolve after the flip.
 */
export async function renderRowAfterPlatformFlip(
  props: RenderProps,
  reactNativeMock: () => Record<string, unknown>
): Promise<TestRenderer.ReactTestRenderer> {
  vi.doMock('react-native', reactNativeMock);
  vi.resetModules();
  const { ChatComposerInputRow: FreshRow } = await import('./chat-composer-input-row');

  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(createElement(FreshRow, makeProps(props)));
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}
