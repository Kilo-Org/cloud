/* eslint-disable max-lines -- Renderer routing, patch-summary, and mounted diff-line tests share the direct-invocation harness. */
import {
  type Part,
  type PatchPart,
  type ReasoningPart,
  type StoredMessage,
  type TextPart,
  type ToolPart,
} from '@kilocode/cloud-agent-sdk';
import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

import { PartRenderer } from './part-renderer';
import { CompactionSeparator } from './compaction-separator';
import { assistantMessage } from './message-bubble-test-utils';
import { ReasoningPartRenderer } from './reasoning-part-renderer';
import { SubtaskPartRenderer } from './subtask-part-renderer';
import { TextPartRenderer } from './text-part-renderer';
import { ToolPartDetailBody } from './tool-part-detail-body';
import { ToolPartRenderer } from './tool-part-renderer';

import '@/i18n';
import type * as ReactI18next from 'react-i18next';

const renderSpies = vi.hoisted(() => ({
  CompactionSeparator: vi.fn((_props: Record<string, unknown>): unknown => null),
  FilePartRenderer: vi.fn((_props: Record<string, unknown>): unknown => null),
  ReasoningPartRenderer: vi.fn((_props: Record<string, unknown>): unknown => null),
  SubtaskPartRenderer: vi.fn((_props: Record<string, unknown>): unknown => null),
  TextPartRenderer: vi.fn((_props: Record<string, unknown>): unknown => null),
  ToolPartRenderer: vi.fn((_props: Record<string, unknown>): unknown => null),
  UiText: vi.fn((_props: Record<string, unknown>): unknown => null),
}));

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => {
      const i18n = actual.getI18n();
      return { t: i18n.t.bind(i18n), i18n };
    },
  };
});

vi.mock('./child-session-section', () => ({}));
vi.mock('./compaction-separator', () => ({
  CompactionSeparator: renderSpies.CompactionSeparator,
}));
vi.mock('./file-part-renderer', () => ({
  FilePartRenderer: renderSpies.FilePartRenderer,
}));
vi.mock('./message-error-boundary', () => ({
  MessageErrorBoundary: ({ children }: { children?: unknown }) => children,
}));
vi.mock('./reasoning-part-renderer', () => ({
  ReasoningPartRenderer: renderSpies.ReasoningPartRenderer,
}));
vi.mock('./subtask-part-renderer', () => ({
  SubtaskPartRenderer: renderSpies.SubtaskPartRenderer,
}));
vi.mock('./text-part-renderer', () => ({
  TextPartRenderer: renderSpies.TextPartRenderer,
}));
vi.mock('./tool-part-renderer', () => ({
  ToolPartRenderer: renderSpies.ToolPartRenderer,
}));
vi.mock('./suggest-tool-card', () => ({
  SuggestToolCardBody: () => null,
}));
// The patch part summary renders `View`/`Text`; the mounted patch-preview test
// mounts the real `ToolPartDetailBody` + `ToolPatchPreview` chain with only the
// leaf `DiffLine` and the native `FlashList` mocked, so these module mocks keep
// React Native out of node.
vi.mock('@shopify/flash-list', async () => {
  const ReactRuntime = await import('react');
  return {
    FlashList: (props: {
      data?: unknown[];
      renderItem?: (info: { item: unknown; index: number }) => React.ReactNode;
      keyExtractor?: (item: unknown, index: number) => string;
      ListHeaderComponent?: React.ReactNode;
      ListFooterComponent?: React.ReactNode;
    }) =>
      ReactRuntime.createElement(
        'FlashList',
        props,
        props.ListHeaderComponent,
        ...(props.data ?? []).map((item, index) =>
          ReactRuntime.createElement(
            ReactRuntime.Fragment,
            { key: props.keyExtractor?.(item, index) ?? index },
            props.renderItem?.({ item, index }) ?? null
          )
        ),
        props.ListFooterComponent
      ),
  };
});
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/text', async () => {
  const { createElement } = await import('react');
  const createText = createElement as (
    type: string,
    props: Record<string, unknown> | null,
    ...children: unknown[]
  ) => React.ReactElement;
  renderSpies.UiText.mockImplementation((props: Record<string, unknown>) => {
    const { children, ...rest } = props;
    return createText('Text', rest, children);
  });
  return { Text: renderSpies.UiText };
});
vi.mock('@/components/pr-review/diff/diff-line', () => ({ DiffLine: 'DiffLine' }));
vi.mock('@/components/ui/icons', () => ({ FileDiff: 'FileDiff' }));
vi.mock('@/components/ui/selectable-text', () => ({ SelectableText: 'SelectableText' }));
vi.mock('./fixed-part-row', () => ({ FixedPartRow: 'FixedPartRow' }));
vi.mock('./open-part-detail-context', () => ({ useOpenPartDetail: () => undefined }));
vi.mock('./tool-card-display', () => ({
  getToolDisplay: () => ({}),
  toolPartHasDetails: () => false,
}));
vi.mock('./tool-card-attachments', () => ({
  getToolFileAttachments: () => [],
  getToolImageAttachments: () => [],
}));
vi.mock('./tool-card-file-attachments', () => ({
  ToolCardFileAttachments: 'ToolCardFileAttachments',
}));
vi.mock('./tool-card-image-attachments', () => ({
  ToolCardImageAttachments: 'ToolCardImageAttachments',
}));
vi.mock('./tool-cards', () => ({
  BashToolCardBody: 'BashToolCardBody',
  EditToolCardBody: 'EditToolCardBody',
  GenericToolCardBody: 'GenericToolCardBody',
  GlobToolCardBody: 'GlobToolCardBody',
  GrepToolCardBody: 'GrepToolCardBody',
  ListToolCardBody: 'ListToolCardBody',
  PatchToolCardBody: 'PatchToolCardBody',
  ReadToolCardBody: 'ReadToolCardBody',
  TaskToolCardBody: 'TaskToolCardBody',
  TodoToolCardBody: 'TodoToolCardBody',
  WebSearchToolCardBody: 'WebSearchToolCardBody',
  WriteToolCardBody: 'WriteToolCardBody',
}));

function renderPartElement(props: React.ComponentProps<typeof PartRenderer>) {
  // Inspect the memoized component's unrendered element tree.
  // eslint-disable-next-line new-cap
  return PartRenderer.type(props);
}

async function mountElement(element: React.ReactElement): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(element);
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

async function updateElement(
  renderer: TestRenderer.ReactTestRenderer,
  element: React.ReactElement
): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    renderer.update(element);
  });
}

function makeReasoningPart(text: string, ended = true): ReasoningPart {
  return {
    id: 'r1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'reasoning',
    text,
    time: { start: 1, end: ended ? 2 : undefined },
  };
}

it('passes message status to the compaction separator', () => {
  const message = assistantMessage('compaction');
  const element = renderPartElement({
    part: { id: 'part', sessionID: 's1', messageID: 'compaction', type: 'compaction', auto: false },
    messageInfo: message.info,
    isStreaming: true,
  });
  expect(element?.type).toBe(CompactionSeparator);
  expect(
    React.isValidElement<{ info?: StoredMessage['info'] }>(element) && element.props.info
  ).toBe(message.info);
  expect(
    React.isValidElement<{ isStreaming?: boolean }>(element) && element.props.isStreaming
  ).toBe(true);
});

function makeSubtaskPart(): Part {
  return {
    id: 's1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'subtask',
    agent: 'explore',
    description: 'Check time zone data',
    prompt: 'Inspect the time zone database',
  };
}

function makeTextPart(text: string, synthetic?: boolean, ended = true): TextPart {
  const part: TextPart = {
    id: 't1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'text',
    text,
    time: { start: 1, end: ended ? 2 : undefined },
  };
  if (synthetic !== undefined) {
    part.synthetic = synthetic;
  }
  return part;
}

function makePatchPart(files: string[]): PatchPart {
  return {
    id: 'p1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'patch',
    hash: 'abc',
    files,
  };
}

const PATCH_TEXT = '*** Begin Patch\n*** Add File: src/a.ts\n+x\n*** End Patch';

function makePatchState(
  tool: 'patch' | 'apply_patch',
  status: ToolPart['state']['status']
): ToolPart['state'] {
  const input = { patchText: PATCH_TEXT };
  const states: Record<ToolPart['state']['status'], ToolPart['state']> = {
    pending: { status: 'pending', input, raw: '' },
    running: { status: 'running', input, time: { start: 1 } },
    error: { status: 'error', input, error: 'patch failed', time: { start: 1, end: 2 } },
    completed: {
      status: 'completed',
      input,
      output: '',
      title: tool,
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
  return states[status];
}

function makePatchToolPart(
  tool: 'patch' | 'apply_patch',
  status: ToolPart['state']['status'] = 'completed'
): ToolPart {
  return {
    id: 'patch-1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    callID: 'call-1',
    tool,
    state: makePatchState(tool, status),
  };
}

function findAll(
  node: unknown,
  predicate: (el: React.ReactElement) => boolean
): React.ReactElement[] {
  const matches: React.ReactElement[] = [];
  function walk(value: unknown): void {
    if (value == null || typeof value === 'string' || typeof value === 'number') {
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        walk(child);
      }
      return;
    }
    if (React.isValidElement(value)) {
      if (predicate(value)) {
        matches.push(value);
      }
      const props = value.props as Record<string, unknown>;
      if (typeof value.type === 'function') {
        walk((value.type as React.FunctionComponent<unknown>)(props));
      } else {
        walk(props.children);
      }
    }
  }
  walk(node);
  return matches;
}

function findText(root: unknown, text: string): React.ReactElement[] {
  return findAll(
    root,
    el => el.type === 'Text' && (el.props as { children?: unknown }).children === text
  );
}

async function mountPatchBody(part: ToolPart): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(React.createElement(ToolPartDetailBody, { part }));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function makeToolPart(): ToolPart {
  return {
    id: 'tool-1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    callID: 'call-1',
    tool: 'bash',
    state: {
      status: 'completed',
      input: { command: 'echo hi' },
      output: 'hi',
      title: 'bash',
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
}

const modelOptions: SessionModelOption[] = [
  {
    id: 'kilo/model',
    name: 'Test Model',
    displayId: 'model',
    variants: [],
    isPreferred: false,
    showGatewayMetadata: false,
    provider: { id: 'kilo', name: 'Kilo' },
    modelRef: { providerID: 'kilo', modelID: 'model' },
  },
];

describe('PartRenderer', () => {
  it('does not mount a completed empty reasoning part', () => {
    const part = makeReasoningPart('', true);
    // Intentionally invoke the component directly to test the routing seam
    // without pulling in React Native in the node test environment.
    const result = renderPartElement({ part, isStreaming: true });
    expect(result).toBeNull();
  });

  it('does not mount a streaming empty reasoning part', () => {
    const part = makeReasoningPart('', false);
    const result = renderPartElement({ part, isStreaming: true });
    expect(result).toBeNull();
  });

  it('renders completed meaningful reasoning through the renderer seam', () => {
    const part = makeReasoningPart('Meaningful reasoning text', true);
    const result = renderPartElement({ part, isStreaming: true });
    expect(result).not.toBeNull();
    const reasoningElement = (
      result as unknown as {
        props: { children: { type: unknown; props: Record<string, unknown> } };
      }
    ).props.children;
    expect(reasoningElement.type).toBe(ReasoningPartRenderer);
    expect(reasoningElement.props).toMatchObject({
      partId: 'r1',
      text: 'Meaningful reasoning text',
      isStreaming: false,
    });
  });

  it('returns null for snapshot-progress parts while streaming', () => {
    const part = makeTextPart('⠋ Initializing snapshot…', true, false);
    const result = renderPartElement({ part, isStreaming: true });
    expect(result).toBeNull();
  });

  it('returns null for snapshot-progress parts when not streaming', () => {
    const part = makeTextPart('⠋ Initializing snapshot…', true, true);
    const result = renderPartElement({ part, isStreaming: false });
    expect(result).toBeNull();
  });

  it('routes subtask parts to SubtaskPartRenderer', () => {
    const part = makeSubtaskPart();
    const result = renderPartElement({ part, isStreaming: false });
    expect(result).not.toBeNull();
    const subtaskElement = (
      result as unknown as {
        props: { children: { type: unknown; props: Record<string, unknown> } };
      }
    ).props.children;
    expect(subtaskElement.type).toBe(SubtaskPartRenderer);
    expect(subtaskElement.props).toMatchObject({ part });
  });

  it('routes normal text parts to TextPartRenderer', () => {
    const part = makeTextPart('Hello world');
    const result = renderPartElement({ part, isStreaming: true });
    expect(result).not.toBeNull();
    const textElement = (
      result as unknown as {
        props: { children: { type: unknown; props: Record<string, unknown> } };
      }
    ).props.children;
    expect(textElement.type).toBe(TextPartRenderer);
    expect(textElement.props).toMatchObject({ text: 'Hello world' });
  });

  it('passes modelOptions through to ToolPartRenderer for a tool part', () => {
    const part = makeToolPart();
    const result = renderPartElement({ part, modelOptions });
    expect(result).not.toBeNull();
    const toolElement = (
      result as unknown as {
        props: { children: { type: unknown; props: Record<string, unknown> } };
      }
    ).props.children;
    expect(toolElement.type).toBe(ToolPartRenderer);
    expect(toolElement.props).toMatchObject({ modelOptions });
  });

  it('passes a supplied remote MCP view resolver through to ToolPartRenderer', () => {
    const part = makeToolPart();
    const resolveRemoteMcpView = vi.fn(() => undefined);
    const result = renderPartElement({ part, resolveRemoteMcpView });
    expect(result).not.toBeNull();
    const toolElement = (
      result as unknown as {
        props: { children: { type: unknown; props: Record<string, unknown> } };
      }
    ).props.children;
    expect(toolElement.type).toBe(ToolPartRenderer);
    expect(toolElement.props.resolveRemoteMcpView).toBe(resolveRemoteMcpView);
  });
});

describe('PartRenderer memoization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('skips unchanged text siblings when a streaming delta updates one part', async () => {
    const stablePart: TextPart = { ...makeTextPart('stable'), id: 'stable' };
    const streamPart: TextPart = { ...makeTextPart('stream'), id: 'stream' };
    const firstInfo = assistantMessage('m1').info;
    const nextInfo = assistantMessage('m2').info;
    const row = (part: TextPart, messageInfo: typeof firstInfo, isStreaming: boolean) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement(PartRenderer, {
          key: 'stable',
          part: stablePart,
          messageInfo,
          isStreaming,
        }),
        React.createElement(PartRenderer, { key: 'stream', part, messageInfo, isStreaming })
      );
    const textCalls = (text: string) =>
      renderSpies.TextPartRenderer.mock.calls.filter(
        ([props]) => (props as { text?: string }).text === text
      );

    const renderer = await mountElement(row(streamPart, firstInfo, true));
    expect(renderSpies.TextPartRenderer).toHaveBeenCalledTimes(2);

    const nextStreamPart: TextPart = { ...streamPart, text: 'stream delta' };
    await updateElement(renderer, row(nextStreamPart, nextInfo, false));

    expect(renderSpies.TextPartRenderer).toHaveBeenCalledTimes(3);
    expect(textCalls('stable')).toHaveLength(1);
    expect(textCalls('stream')).toHaveLength(1);
    expect(textCalls('stream delta')).toHaveLength(1);

    await updateElement(renderer, row(nextStreamPart, firstInfo, true));
    expect(renderSpies.TextPartRenderer).toHaveBeenCalledTimes(3);
    renderer.unmount();
  });

  it('re-renders compaction separators only for message status changes', async () => {
    const part: Part = {
      id: 'compaction',
      sessionID: 's1',
      messageID: 'm1',
      type: 'compaction',
      auto: false,
    };
    const firstInfo = assistantMessage('m1').info;
    const nextInfo = assistantMessage('m2').info;
    const renderer = await mountElement(
      React.createElement(PartRenderer, {
        part,
        messageInfo: firstInfo,
        isStreaming: false,
      })
    );
    expect(renderSpies.CompactionSeparator).toHaveBeenCalledTimes(1);
    expect(renderSpies.CompactionSeparator.mock.calls.at(-1)?.[0]).toMatchObject({
      info: firstInfo,
      isStreaming: false,
    });

    await updateElement(
      renderer,
      React.createElement(PartRenderer, { part, messageInfo: firstInfo, isStreaming: true })
    );
    expect(renderSpies.CompactionSeparator).toHaveBeenCalledTimes(2);
    expect(renderSpies.CompactionSeparator.mock.calls.at(-1)?.[0]).toMatchObject({
      info: firstInfo,
      isStreaming: true,
    });

    await updateElement(
      renderer,
      React.createElement(PartRenderer, { part, messageInfo: nextInfo, isStreaming: true })
    );
    expect(renderSpies.CompactionSeparator).toHaveBeenCalledTimes(3);

    await updateElement(
      renderer,
      React.createElement(PartRenderer, {
        part,
        messageInfo: nextInfo,
        isStreaming: true,
        defaultReasoningExpanded: true,
        modelOptions: [...modelOptions],
        getChildMessages: () => [],
        onOpenChildSession: vi.fn<() => void>(),
        resolveRemoteMcpView: vi.fn(() => undefined),
      })
    );
    expect(renderSpies.CompactionSeparator).toHaveBeenCalledTimes(3);
    renderer.unmount();
  });

  it('re-renders reasoning parts for computed streaming state and expansion changes', async () => {
    const endedPart = makeReasoningPart('done', true);
    const livePart = makeReasoningPart('live', false);
    const nextInfo = assistantMessage('m2').info;
    const renderer = await mountElement(
      React.createElement(PartRenderer, {
        part: endedPart,
        isStreaming: true,
        defaultReasoningExpanded: false,
      })
    );
    expect(renderSpies.ReasoningPartRenderer).toHaveBeenCalledTimes(1);
    expect(renderSpies.ReasoningPartRenderer.mock.calls.at(-1)?.[0]).toMatchObject({
      partId: 'r1',
      text: 'done',
      isStreaming: false,
      defaultExpanded: false,
    });

    await updateElement(
      renderer,
      React.createElement(PartRenderer, {
        part: endedPart,
        isStreaming: false,
        defaultReasoningExpanded: false,
      })
    );
    expect(renderSpies.ReasoningPartRenderer).toHaveBeenCalledTimes(1);

    await updateElement(
      renderer,
      React.createElement(PartRenderer, {
        part: endedPart,
        isStreaming: false,
        defaultReasoningExpanded: true,
      })
    );
    expect(renderSpies.ReasoningPartRenderer).toHaveBeenCalledTimes(2);
    expect(renderSpies.ReasoningPartRenderer.mock.calls.at(-1)?.[0]).toMatchObject({
      defaultExpanded: true,
    });

    await updateElement(
      renderer,
      React.createElement(PartRenderer, {
        part: endedPart,
        messageInfo: nextInfo,
        isStreaming: false,
        defaultReasoningExpanded: true,
      })
    );
    expect(renderSpies.ReasoningPartRenderer).toHaveBeenCalledTimes(2);

    await updateElement(
      renderer,
      React.createElement(PartRenderer, {
        part: livePart,
        isStreaming: true,
        defaultReasoningExpanded: true,
      })
    );
    expect(renderSpies.ReasoningPartRenderer).toHaveBeenCalledTimes(3);
    expect(renderSpies.ReasoningPartRenderer.mock.calls.at(-1)?.[0]).toMatchObject({
      isStreaming: true,
    });

    await updateElement(
      renderer,
      React.createElement(PartRenderer, {
        part: livePart,
        isStreaming: false,
        defaultReasoningExpanded: true,
      })
    );
    expect(renderSpies.ReasoningPartRenderer).toHaveBeenCalledTimes(4);
    expect(renderSpies.ReasoningPartRenderer.mock.calls.at(-1)?.[0]).toMatchObject({
      isStreaming: false,
    });
    renderer.unmount();
  });

  it('re-renders tool parts for their props and keeps the nested part renderer stable', async () => {
    const part = makeToolPart();
    const nextInfo = assistantMessage('m2').info;
    const getChildMessages = () => [];
    const nextGetChildMessages = (sessionId: string): StoredMessage[] => [
      assistantMessage(sessionId),
    ];
    const onOpenChildSession = vi.fn<() => void>();
    const nextOnOpenChildSession = vi.fn<() => void>();
    const resolveRemoteMcpView = vi.fn(() => undefined);
    const nextResolveRemoteMcpView = vi.fn(() => undefined);
    const nextModelOptions = [...modelOptions];

    let currentProps: React.ComponentProps<typeof PartRenderer> = {
      part,
      getChildMessages,
      onOpenChildSession,
      modelOptions,
      resolveRemoteMcpView,
    };
    const renderer = await mountElement(React.createElement(PartRenderer, currentProps));
    const update = async (
      overrides: Partial<React.ComponentProps<typeof PartRenderer>>
    ): Promise<void> => {
      currentProps = { ...currentProps, ...overrides };
      await updateElement(renderer, React.createElement(PartRenderer, currentProps));
    };
    expect(renderSpies.ToolPartRenderer).toHaveBeenCalledTimes(1);
    const renderPart = (
      renderSpies.ToolPartRenderer.mock.calls[0]?.[0] as { renderPart?: unknown } | undefined
    )?.renderPart;
    expect(typeof renderPart).toBe('function');

    await update({
      messageInfo: nextInfo,
      isStreaming: true,
      defaultReasoningExpanded: true,
      modelOptions: nextModelOptions,
    });
    expect(renderSpies.ToolPartRenderer).toHaveBeenCalledTimes(2);
    expect(
      (renderSpies.ToolPartRenderer.mock.calls[1]?.[0] as { renderPart?: unknown } | undefined)
        ?.renderPart
    ).toBe(renderPart);

    await update({ getChildMessages: nextGetChildMessages });
    expect(renderSpies.ToolPartRenderer).toHaveBeenCalledTimes(3);

    await update({ onOpenChildSession: nextOnOpenChildSession });
    expect(renderSpies.ToolPartRenderer).toHaveBeenCalledTimes(4);

    await update({ resolveRemoteMcpView: nextResolveRemoteMcpView });
    expect(renderSpies.ToolPartRenderer).toHaveBeenCalledTimes(5);

    await update({
      messageInfo: nextInfo,
      isStreaming: false,
      defaultReasoningExpanded: false,
    });
    expect(renderSpies.ToolPartRenderer).toHaveBeenCalledTimes(5);

    await update({ part: { ...part } });
    expect(renderSpies.ToolPartRenderer).toHaveBeenCalledTimes(6);
    expect(
      (renderSpies.ToolPartRenderer.mock.calls[5]?.[0] as { renderPart?: unknown } | undefined)
        ?.renderPart
    ).toBe(renderPart);
    renderer.unmount();
  });

  it('ignores unrelated props for text, file, subtask, and patch parts', async () => {
    const firstInfo = assistantMessage('m1').info;
    const nextInfo = assistantMessage('m2').info;
    const unrelated: Partial<React.ComponentProps<typeof PartRenderer>> = {
      messageInfo: nextInfo,
      isStreaming: false,
      getChildMessages: () => [],
      defaultReasoningExpanded: true,
      onOpenChildSession: vi.fn<() => void>(),
      modelOptions: [...modelOptions],
      resolveRemoteMcpView: vi.fn(() => undefined),
    };

    const textPart = makeTextPart('stable text');
    const textRenderer = await mountElement(
      React.createElement(PartRenderer, {
        part: textPart,
        messageInfo: firstInfo,
        isStreaming: true,
      })
    );
    expect(renderSpies.TextPartRenderer).toHaveBeenCalledTimes(1);
    await updateElement(
      textRenderer,
      React.createElement(PartRenderer, { part: textPart, ...unrelated })
    );
    expect(renderSpies.TextPartRenderer).toHaveBeenCalledTimes(1);
    textRenderer.unmount();

    const filePart: Part = {
      id: 'file-1',
      sessionID: 's1',
      messageID: 'm1',
      type: 'file',
      mime: 'text/plain',
      url: 'file:///tmp/notes.txt',
      filename: 'notes.txt',
    };
    const fileRenderer = await mountElement(
      React.createElement(PartRenderer, {
        part: filePart,
        messageInfo: firstInfo,
        isStreaming: true,
      })
    );
    expect(renderSpies.FilePartRenderer).toHaveBeenCalledTimes(1);
    await updateElement(
      fileRenderer,
      React.createElement(PartRenderer, { part: filePart, ...unrelated })
    );
    expect(renderSpies.FilePartRenderer).toHaveBeenCalledTimes(1);
    fileRenderer.unmount();

    const subtaskPart = makeSubtaskPart();
    const subtaskRenderer = await mountElement(
      React.createElement(PartRenderer, {
        part: subtaskPart,
        messageInfo: firstInfo,
        isStreaming: true,
      })
    );
    expect(renderSpies.SubtaskPartRenderer).toHaveBeenCalledTimes(1);
    await updateElement(
      subtaskRenderer,
      React.createElement(PartRenderer, { part: subtaskPart, ...unrelated })
    );
    expect(renderSpies.SubtaskPartRenderer).toHaveBeenCalledTimes(1);
    subtaskRenderer.unmount();

    const patchPart = makePatchPart(['src/a.ts']);
    const patchRenderer = await mountElement(
      React.createElement(PartRenderer, {
        part: patchPart,
        messageInfo: firstInfo,
        isStreaming: true,
      })
    );
    expect(renderSpies.UiText).toHaveBeenCalledTimes(2);
    await updateElement(
      patchRenderer,
      React.createElement(PartRenderer, { part: patchPart, ...unrelated })
    );
    expect(renderSpies.UiText).toHaveBeenCalledTimes(2);
    patchRenderer.unmount();
  });
});

describe('PartRenderer patch part summary', () => {
  // `/workspace/<userId>/sessions/<sessionId>` with the repo cloned at that
  // root (services/cloud-agent-next/src/workspace.ts:202).
  const WORKSPACE_ROOT = '/workspace/a7e4d40b-c28c-4df1-9a1e-f88e7eb467f1/sessions/ses_W1s2';
  // `/workspace/<userId>/worktrees/<worktreeId>` is the root a worktree-backed
  // session clones into instead (services/cloud-agent-next/src/workspace.ts:211).
  const WORKTREE_ROOT =
    '/workspace/a7e4d40b-c28c-4df1-9a1e-f88e7eb467f1/worktrees/worktree_9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';

  it('renders the file count and paths for a patch part', () => {
    const part = makePatchPart(['src/a.ts', 'src/b.ts']);
    const result = renderPartElement({ part });
    expect(result).not.toBeNull();
    expect(findText(result, 'Updated 2 files')).toHaveLength(1);
    expect(findText(result, 'src/a.ts')).toHaveLength(1);
    expect(findText(result, 'src/b.ts')).toHaveLength(1);
  });

  it('uses the singular label for a single file', () => {
    const part = makePatchPart(['src/a.ts']);
    const result = renderPartElement({ part });
    expect(findText(result, 'Updated 1 file')).toHaveLength(1);
  });

  it('shows the repo-relative file name for an absolute workspace path', () => {
    const part = makePatchPart([`${WORKSPACE_ROOT}/README.md`]);
    const result = renderPartElement({ part });
    expect(result).not.toBeNull();
    expect(findText(result, 'README.md')).toHaveLength(1);
    expect(
      findAll(
        result,
        el =>
          el.type === 'Text' &&
          String((el.props as { children?: unknown }).children).includes('/workspace/')
      )
    ).toHaveLength(0);
  });

  it('keeps the nested repo-relative path for an absolute workspace path', () => {
    const part = makePatchPart([`${WORKSPACE_ROOT}/src/cli.test.ts`]);
    const result = renderPartElement({ part });
    expect(findText(result, 'src/cli.test.ts')).toHaveLength(1);
  });

  it('strips an org-scoped workspace prefix', () => {
    const part = makePatchPart(['/workspace/org-1/user-1/sessions/ses_W1s2/src/a.ts']);
    const result = renderPartElement({ part });
    expect(findText(result, 'src/a.ts')).toHaveLength(1);
  });

  it('strips a worktree workspace prefix', () => {
    const part = makePatchPart([`${WORKTREE_ROOT}/README.md`]);
    const result = renderPartElement({ part });
    expect(result).not.toBeNull();
    expect(findText(result, 'README.md')).toHaveLength(1);
    expect(
      findAll(
        result,
        el =>
          el.type === 'Text' &&
          String((el.props as { children?: unknown }).children).includes('/workspace/')
      )
    ).toHaveLength(0);
  });

  it('strips an org-scoped worktree workspace prefix from a nested path', () => {
    expect(
      cloudAgentFileLabel('/workspace/org-1/user-1/worktrees/worktree_9b1deb4d/src/nested/a.ts')
    ).toBe('src/nested/a.ts');
  });

  it('renders each file row as a single middle-ellipsized line', () => {
    const part = makePatchPart([`${WORKSPACE_ROOT}/src/a.ts`]);
    const result = renderPartElement({ part });
    const [fileRow] = findAll(
      result,
      el => el.type === 'Text' && (el.props as { numberOfLines?: number }).numberOfLines === 1
    );
    expect(fileRow).toBeDefined();
    expect(fileRow?.props).toMatchObject({ numberOfLines: 1, ellipsizeMode: 'middle' });
  });

  it('leaves a path without the workspace prefix untouched', () => {
    expect(cloudAgentFileLabel('src/a.ts')).toBe('src/a.ts');
  });

  it('strips the absolute workspace prefix from a nested path', () => {
    expect(cloudAgentFileLabel(`${WORKSPACE_ROOT}/src/nested/a.ts`)).toBe('src/nested/a.ts');
  });

  it('returns null for a patch part with no files', () => {
    const part = makePatchPart([]);
    const result = renderPartElement({ part });
    expect(result).toBeNull();
  });

  it('renders all 50 file rows without a truncation notice at the cap', () => {
    const files = Array.from({ length: 50 }, (_, index) => `src/file-${index}.ts`);
    const part = makePatchPart(files);
    const result = renderPartElement({ part });
    expect(result).not.toBeNull();
    expect(findText(result, 'Updated 50 files')).toHaveLength(1);
    for (const file of files) {
      expect(findText(result, file)).toHaveLength(1);
    }
    expect(
      findAll(
        result,
        el =>
          el.type === 'Text' &&
          (el.props as { accessibilityLabel?: string }).accessibilityLabel === 'Content truncated'
      )
    ).toHaveLength(0);
  });

  it('caps rendered file rows and shows a truncation notice above the cap', () => {
    const files = Array.from({ length: 60 }, (_, index) => `src/file-${index}.ts`);
    const part = makePatchPart(files);
    const result = renderPartElement({ part });
    expect(result).not.toBeNull();
    expect(findText(result, 'Updated 60 files')).toHaveLength(1);
    expect(findText(result, 'src/file-0.ts')).toHaveLength(1);
    expect(findText(result, 'src/file-49.ts')).toHaveLength(1);
    expect(findText(result, 'src/file-50.ts')).toHaveLength(0);
    expect(findText(result, 'src/file-59.ts')).toHaveLength(0);
    const fileRows = findAll(
      result,
      el => el.type === 'Text' && (el.props as { numberOfLines?: number }).numberOfLines === 1
    );
    expect(fileRows).toHaveLength(50);
    expect(
      fileRows.every(el => (el.props as { ellipsizeMode?: string }).ellipsizeMode === 'middle')
    ).toBe(true);
    const notices = findAll(
      result,
      el =>
        el.type === 'Text' &&
        (el.props as { accessibilityLabel?: string }).accessibilityLabel === 'Content truncated'
    );
    expect(notices).toHaveLength(1);
    expect(findText(result, 'Truncated')).toHaveLength(1);
  });
});

describe('ToolPartDetailBody mounted patch preview diff lines', () => {
  it.each(
    (['patch', 'apply_patch'] as const).flatMap(tool =>
      (['pending', 'running', 'completed', 'error'] as const).map(status => [tool, status] as const)
    )
  )('renders diff lines for tool %s in the %s state', async (tool, status) => {
    const renderer = await mountPatchBody(makePatchToolPart(tool, status));
    const diffLines = renderer.root.findAll(node => String(node.type) === 'DiffLine');
    expect(diffLines).toHaveLength(1);
    const errorLines = renderer.root.findAll(
      node => String(node.type) === 'SelectableText' && node.props.children === 'patch failed'
    );
    expect(errorLines).toHaveLength(status === 'error' ? 1 : 0);
  });
});
