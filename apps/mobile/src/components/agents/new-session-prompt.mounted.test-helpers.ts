import { createElement } from 'react';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';

import { type AppLockStatus, AppUnlockStatusContext } from '@/lib/app-unlock-status-context';
import { NewSessionPrompt } from './new-session-prompt';

export type PromptProps = Parameters<typeof NewSessionPrompt>[0];

function noop() {
  return undefined;
}

export function makeProps(overrides: Partial<PromptProps> = {}): PromptProps {
  return {
    attachmentMax: 5,
    attachments: [],
    isCreating: false,
    isLoadingModels: false,
    isModelsError: false,
    mode: 'code',
    model: 'anthropic/claude-sonnet-4',
    modelOptions: [],
    onChangeText: noop,
    onAddAttachment: noop,
    onModeChange: noop,
    onModelSelect: noop,
    onMoveAttachment: noop,
    onPrefillAttachments: () => Promise.resolve(),
    onRefetchModels: noop,
    onRemoveAttachment: noop,
    onReorderAttachments: noop,
    onRetryAttachment: noop,
    variant: 'medium',
    voiceInputSettlerRef: { current: null },
    ...overrides,
  };
}

/** The prompt surface's one editable field, found by its own character cap. */
export function findPromptInput(renderer: ReactTestRenderer) {
  return renderer.root.find(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'TextInput' &&
      node.props.maxLength === CLOUD_AGENT_PROMPT_MAX_LENGTH
  );
}

export function promptView(
  overrides: Partial<PromptProps>,
  appLockStatus: AppLockStatus = 'unlocked'
) {
  return createElement(
    AppUnlockStatusContext.Provider,
    { value: appLockStatus },
    createElement(NewSessionPrompt, makeProps(overrides))
  );
}

export async function mountPrompt(
  overrides: Partial<PromptProps> = {},
  appLockStatus: AppLockStatus = 'unlocked'
): Promise<ReactTestRenderer> {
  const holder: { current?: ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(promptView(overrides, appLockStatus));
  });
  if (!holder.current) {
    throw new Error('prompt did not mount');
  }
  return holder.current;
}
