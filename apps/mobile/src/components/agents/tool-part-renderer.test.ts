/* eslint-disable max-lines -- routing fixtures and the shared status/part matrix cover both card entry points */
import { type Part, type StoredMessage, type ToolPart } from '@kilocode/cloud-agent-sdk';
import * as React from 'react';
import { Pressable } from 'react-native';
import { type ReactTestInstance } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { SpinningIcon } from '@/components/ui/spinning-icon';
import { Text } from '@/components/ui/text';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';
import { renderWithProviders } from '@/test/render-with-providers';

import { i18n } from '@/i18n';

import {
  BashToolCard,
  EditToolCard,
  GenericToolCard,
  GlobToolCard,
  GrepToolCard,
  ListToolCard,
  McpAppToolCard,
  PatchToolCard,
  ReadToolCard,
  SkillToolCard,
  TaskToolCard,
  TodoToolCard,
  WebSearchToolCard,
  WriteToolCard,
} from './tool-cards';
import { SuggestToolCard } from './suggest-tool-card';
import { ChildSessionMessage, ChildSessionSection } from './child-session-section';
import { getChildSessionActivityLabel, getChildSessionCardState } from './child-session-card-state';
import type * as MessageVisibility from './message-visibility';
import { ToolPartRenderer } from './tool-part-renderer';
import {
  CANONICAL_TOOL_NAMES,
  type CanonicalToolName,
  resolveToolPresentationKind,
} from './tool-presentation';
import type * as ToolPresentation from './tool-presentation';

vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View' }));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  LinearTransition: { duration: () => ({}) },
}));
vi.mock('@/components/ui/icons', () => ({ Bot: 'Bot', Loader2: 'Loader2' }));
vi.mock('@/components/ui/directional-icons', () => ({ DirectionalChevronRight: 'ChevronRight' }));
vi.mock('@/components/ui/spinning-icon', () => ({ SpinningIcon: 'SpinningIcon' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({}) }));
vi.mock('./message-error-boundary', () => ({ MessageErrorBoundary: 'MessageErrorBoundary' }));
vi.mock('./suggest-tool-card', () => ({
  SuggestToolCard: 'SuggestToolCard',
}));
vi.mock('@/lib/chat/remote-mcp-surface', () => ({
  remoteServerView: (tool: string) =>
    tool === 'mcp_alpha_chart'
      ? { serverId: 'alpha', serverToolName: 'chart', resourceUri: 'ui://alpha/chart.html' }
      : undefined,
}));
vi.mock('./tool-cards', () => ({
  BashToolCard: 'BashToolCard',
  EditToolCard: 'EditToolCard',
  GenericToolCard: 'GenericToolCard',
  GlobToolCard: 'GlobToolCard',
  GrepToolCard: 'GrepToolCard',
  ListToolCard: 'ListToolCard',
  McpAppToolCard: 'McpAppToolCard',
  PatchToolCard: 'PatchToolCard',
  ReadToolCard: 'ReadToolCard',
  SkillToolCard: 'SkillToolCard',
  TaskToolCard: 'TaskToolCard',
  TodoToolCard: 'TodoToolCard',
  WebSearchToolCard: 'WebSearchToolCard',
  WriteToolCard: 'WriteToolCard',
}));

const { partRendersContentSpy, resolveToolPresentationKindSpy } = vi.hoisted(() => ({
  partRendersContentSpy: vi.fn(),
  resolveToolPresentationKindSpy: vi.fn(),
}));
vi.mock('./message-visibility', async importOriginal => {
  const actual = await importOriginal<typeof MessageVisibility>();
  partRendersContentSpy.mockImplementation(actual.partRendersContent);
  return { ...actual, partRendersContent: partRendersContentSpy };
});
vi.mock('./tool-presentation', async importOriginal => {
  const actual = await importOriginal<typeof ToolPresentation>();
  resolveToolPresentationKindSpy.mockImplementation(actual.resolveToolPresentationKind);
  return { ...actual, resolveToolPresentationKind: resolveToolPresentationKindSpy };
});

const completedState: Extract<ToolPart['state'], { status: 'completed' }> = {
  status: 'completed',
  input: { command: 'echo hi' },
  output: 'hi',
  title: 'bash',
  metadata: {},
  time: { start: 1, end: 2 },
};

const taskCompletedState: Extract<ToolPart['state'], { status: 'completed' }> = {
  status: 'completed',
  input: { description: 'child task', subagent_type: 'General' },
  output: '',
  title: 'task',
  metadata: { sessionId: 'child-1' },
  time: { start: 1, end: 2 },
};

function makeToolPart(tool: string, state: ToolPart['state']): ToolPart {
  return {
    id: `${tool}-1`,
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    callID: 'call-1',
    tool,
    state,
  };
}

function makeStoredMessage(parts: Part[] = []): StoredMessage {
  return {
    info: {
      id: 'm1',
      sessionID: 's1',
      role: 'assistant',
      time: { created: 1 },
      parentID: 'm0',
      modelID: 'model',
      providerID: 'kilo',
      mode: 'code',
      agent: 'build',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts,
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
      walk((value.props as Record<string, unknown>).children);
    }
  }
  walk(node);
  return matches;
}

function findByType(node: unknown, type: React.ElementType): React.ReactElement[] {
  return findAll(node, el => el.type === type);
}

const cardByTool: Record<CanonicalToolName, React.ElementType> = {
  read: ReadToolCard,
  edit: EditToolCard,
  write: WriteToolCard,
  bash: BashToolCard,
  glob: GlobToolCard,
  grep: GrepToolCard,
  websearch: WebSearchToolCard,
  list: ListToolCard,
  patch: PatchToolCard,
  todoread: TodoToolCard,
  task: TaskToolCard,
  suggest: SuggestToolCard,
  skill: SkillToolCard,
};

const routingTable: [CanonicalToolName, React.ElementType][] = CANONICAL_TOOL_NAMES.map(tool => [
  tool,
  cardByTool[tool],
]);

function makeTaskState(status: ToolPart['state']['status']): ToolPart['state'] {
  const input = taskCompletedState.input;
  const metadata = taskCompletedState.metadata;
  if (status === 'pending') {
    return { status, input, raw: '' };
  }
  if (status === 'running') {
    return { status, input, metadata, time: { start: 1 } };
  }
  if (status === 'error') {
    return { status, input, metadata, error: 'failed', time: { start: 1, end: 2 } };
  }
  return taskCompletedState;
}

function textContent(node: ReactTestInstance | string): string {
  return typeof node === 'string' ? node : node.children.map(textContent).join('');
}

const childPartBase = { id: 'activity', sessionID: 'child-1', messageID: 'child-message' };
const textPart: Part = { ...childPartBase, type: 'text', text: 'The answer' };
const activityParts: [string, Part, string][] = [
  ['text', textPart, 'Writing response'],
  [
    'reasoning',
    { ...childPartBase, type: 'reasoning', text: 'Thinking', time: { start: 1 } },
    'Thinking',
  ],
  [
    'snapshot progress',
    { ...childPartBase, type: 'text', text: 'Initializing snapshot…', synthetic: true },
    'Initializing snapshot…',
  ],
  ['step start', { ...childPartBase, type: 'step-start' }, 'Considering next steps'],
  [
    'step finish',
    {
      ...childPartBase,
      type: 'step-finish',
      reason: 'stop',
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    'Considering next steps',
  ],
];
const toolActivities: [string, Record<string, unknown>, string][] = [
  ['read', { filePath: '/project/spec.md' }, 'read spec.md'],
  ['edit', { filePath: '/project/spec.md' }, 'edit spec.md'],
  ['write', { filePath: '/project/spec.md' }, 'write spec.md'],
  ['bash', { command: 'pnpm test' }, 'bash pnpm'],
  ['glob', { pattern: '**/*.ts' }, 'glob **/*.ts'],
  ['grep', { pattern: 'handler' }, 'grep handler'],
  ['task', { description: 'Nested work' }, 'task Nested work'],
  ...[
    'list',
    'patch',
    'apply_patch',
    'websearch',
    'webfetch',
    'codesearch',
    'todoread',
    'todowrite',
    'question',
    'suggest',
    'plan_enter',
    'plan_exit',
    'unknown-tool',
  ].map(tool => [tool, {}, tool] satisfies [string, Record<string, unknown>, string]),
];
/** The card's visible and announced state, in the active language. */
const STATUS_LABEL_KEY = {
  pending: 'common.pending',
  running: 'common.running',
  completed: 'common.completed',
  error: 'common.failed',
} satisfies Record<'pending' | 'running' | 'completed' | 'error', string>;

const activityHistories: [string, StoredMessage[], string][] = [
  ['empty history', [], 'Thinking'],
  ['incomplete history', [makeStoredMessage()], 'Thinking'],
  [
    'delayed latest parts',
    [makeStoredMessage([textPart]), makeStoredMessage()],
    'Writing response',
  ],
  ...activityParts.map(
    ([name, part, activity]) =>
      [name, [makeStoredMessage([part])], activity] satisfies [string, StoredMessage[], string]
  ),
  ...toolActivities.flatMap(([tool, input, activity]) =>
    (['pending', 'running', 'completed', 'error'] as const).map(
      status =>
        [
          `${status} ${tool}`,
          [makeStoredMessage([makeToolPart(tool, { ...makeTaskState(status), input })])],
          activity,
        ] satisfies [string, StoredMessage[], string]
    )
  ),
];

// One executable matrix checks the projection and both production entry points.
describe.each(['top-level', 'nested'] as const)('%s child-card initial history', entry => {
  describe.each([
    { status: 'pending', active: true, canOpen: false },
    { status: 'running', active: true, canOpen: true },
    { status: 'completed', active: false, canOpen: true },
    { status: 'error', active: false, canOpen: true },
  ] as const)('$status parent', ({ status, active, canOpen }) => {
    it.each(activityHistories)(
      'keeps activity and child access consistent for %s',
      async (_name, messages, activity) => {
        const part = makeToolPart('task', makeTaskState(status));
        const childMessages = canOpen ? messages : [];
        const activeActivity = canOpen ? activity : 'Waiting for activity';
        const expectedActivity = active ? activeActivity : '';
        const modelLabel = childMessages.length > 0 ? 'Test Model' : '';
        const projected = getChildSessionCardState(part, childMessages);
        expect(getChildSessionActivityLabel(projected.latestActivity)).toBe(expectedActivity);

        const openedChildren: [string, string][] = [];
        const props = {
          getChildMessages: (id: string) => (id === 'child-1' ? messages : []),
          renderPart: () => null,
          onOpenChildSession: (id: string, title: string) => {
            openedChildren.push([id, title]);
          },
          modelOptions,
        };
        const element =
          entry === 'top-level'
            ? React.createElement(ToolPartRenderer, { ...props, part })
            : React.createElement(ChildSessionMessage, {
                ...props,
                message: makeStoredMessage([part]),
                depth: 1,
              });
        const { renderer, unmount } = await renderWithProviders(element);
        const statusLabel = i18n.t(STATUS_LABEL_KEY[status]);
        try {
          expect(textContent(renderer.root)).toBe(
            `Generalchild task${modelLabel}${expectedActivity}${statusLabel}`
          );
          expect(renderer.root.findAllByType(SpinningIcon)).toHaveLength(active ? 1 : 0);
          const button = renderer.root.findByType(Pressable);
          expect(button.props.accessibilityRole).toBe('button');
          expect(button.props.accessibilityLabel).toContain('General, child task');
          expect(button.props.accessibilityLabel).toContain(statusLabel);
          expect(button.props.accessibilityLabel).not.toContain(status);
          if (modelLabel) {
            expect(button.props.accessibilityLabel).toContain(modelLabel);
          }
          if (active) {
            expect(button.props.accessibilityLabel).toContain(expectedActivity);
          } else {
            expect(button.props.accessibilityLabel).not.toContain(activity);
            expect(renderer.root.findAllByType(Text)).toHaveLength(modelLabel ? 4 : 3);
          }
          expect(button.props.disabled).toBe(!canOpen);
          expect(button.props.accessibilityState).toEqual({ disabled: !canOpen });
          const { onPress } = button.props as { onPress: () => void };
          onPress();
          expect(openedChildren).toEqual(canOpen ? [['child-1', 'child task']] : []);
        } finally {
          unmount();
        }
      }
    );
  });
});

describe('ChildSessionMessage visibility', () => {
  it.each([
    [],
    [{ type: 'step-start', id: 'step', sessionID: 's1', messageID: 'm1' }],
    [{ type: 'text', text: '  ', id: 'text', sessionID: 's1', messageID: 'm1' }],
    [makeToolPart('plan_exit', completedState)],
  ] satisfies Part[][])('renders no gray wrapper for hidden parts %j', async (...parts) => {
    const { renderer, unmount } = await renderWithProviders(
      React.createElement(ChildSessionMessage, {
        message: makeStoredMessage(parts),
        depth: 0,
        getChildMessages: () => [],
        renderPart: () => null,
        onOpenChildSession: vi.fn<(sessionId: string, title: string) => void>(),
      })
    );
    try {
      expect(renderer.toJSON()).toBeNull();
    } finally {
      unmount();
    }
  });
});

describe('ToolPartRenderer routing', () => {
  it.each(routingTable)('routes tool %s to its card', (tool, card) => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ToolPartRenderer({ part: makeToolPart(tool, completedState) });
    expect(findByType(root, card)).toHaveLength(1);
  });

  it('routes unknown tools to the generic card', () => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ToolPartRenderer({ part: makeToolPart('some-new-tool', completedState) });
    expect(findByType(root, GenericToolCard)).toHaveLength(1);
  });

  it('delegates visibility and route selection to the shared contracts', () => {
    partRendersContentSpy.mockClear();
    resolveToolPresentationKindSpy.mockClear();
    const part = makeToolPart('bash', completedState);
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ToolPartRenderer({ part });
    expect(findByType(root, BashToolCard)).toHaveLength(1);
    expect(partRendersContentSpy).toHaveBeenCalledWith(part);
    expect(resolveToolPresentationKindSpy).toHaveBeenCalledWith('bash');
  });

  it.each(['apply_patch', 'codesearch', 'webfetch', 'todoread', 'todowrite'])(
    'resolves the alias %s through the shared presentation contract',
    tool => {
      resolveToolPresentationKindSpy.mockClear();
      // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
      ToolPartRenderer({ part: makeToolPart(tool, completedState) });
      expect(resolveToolPresentationKindSpy).toHaveBeenCalledWith(tool);
    }
  );

  it('routes a completed remote tool to the view card when a caller supplies its view', () => {
    const view = {
      serverId: 'alpha',
      serverToolName: 'chart',
      resourceUri: 'ui://alpha/chart.html',
    };
    const resolveRemoteMcpView = vi.fn((tool: string) =>
      tool === 'mcp_alpha_chart' ? view : undefined
    );
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ToolPartRenderer({
      part: makeToolPart('mcp_alpha_chart', completedState),
      resolveRemoteMcpView,
    });
    expect(resolveRemoteMcpView).toHaveBeenCalledWith('mcp_alpha_chart');
    expect(findByType(root, McpAppToolCard)).toHaveLength(1);
    expect(findByType(root, GenericToolCard)).toHaveLength(0);
    expect(findByType(root, McpAppToolCard)[0]?.props).toMatchObject({ view });
  });

  it('keeps the plain row for a matching tool name when no caller supplies its view', () => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ToolPartRenderer({ part: makeToolPart('mcp_alpha_chart', completedState) });
    expect(findByType(root, McpAppToolCard)).toHaveLength(0);
    expect(findByType(root, GenericToolCard)).toHaveLength(1);
  });

  it('keeps the plain row for a remote tool whose server attached no view', () => {
    const resolveRemoteMcpView = vi.fn(() => undefined);
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ToolPartRenderer({
      part: makeToolPart('mcp_alpha_read', completedState),
      resolveRemoteMcpView,
    });
    expect(findByType(root, McpAppToolCard)).toHaveLength(0);
    expect(findByType(root, GenericToolCard)).toHaveLength(1);
  });

  it('keeps the plain row for a view’s call that has not finished', () => {
    const running: ToolPart['state'] = {
      status: 'running',
      input: {},
      time: { start: 1 },
    };
    const resolveRemoteMcpView = vi.fn(() => ({
      serverId: 'alpha',
      serverToolName: 'chart',
      resourceUri: 'ui://alpha/chart.html',
    }));
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ToolPartRenderer({
      part: makeToolPart('mcp_alpha_chart', running),
      resolveRemoteMcpView,
    });
    expect(resolveRemoteMcpView).not.toHaveBeenCalled();
    expect(findByType(root, McpAppToolCard)).toHaveLength(0);
    expect(findByType(root, GenericToolCard)).toHaveLength(1);
  });

  it.each(['plan_exit', 'plan_enter'])('returns null for %s parts', tool => {
    partRendersContentSpy.mockClear();
    const part = makeToolPart(tool, completedState);
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const result = ToolPartRenderer({ part });
    expect(result).toBeNull();
    expect(partRendersContentSpy).toHaveBeenCalledWith(part);
  });

  it.each([
    ['read', 'read'],
    ['edit', 'edit'],
    ['write', 'write'],
    ['bash', 'bash'],
    ['glob', 'glob'],
    ['grep', 'grep'],
    ['websearch', 'websearch'],
    ['codesearch', 'websearch'],
    ['webfetch', 'websearch'],
    ['list', 'list'],
    ['patch', 'patch'],
    ['apply_patch', 'patch'],
    ['todoread', 'todo'],
    ['todowrite', 'todo'],
    ['task', 'task'],
    ['suggest', 'suggest'],
    ['skill', 'skill'],
    ['unknown-tool', 'generic'],
    ['constructor', 'generic'],
    ['toString', 'generic'],
    ['hasOwnProperty', 'generic'],
    ['__proto__', 'generic'],
  ] as const)('resolveToolPresentationKind maps %s to %s', (tool, kind) => {
    expect(resolveToolPresentationKind(tool)).toBe(kind);
  });
});

describe('ToolPartRenderer child navigation seam', () => {
  it('routes a task part with all child handlers to ChildSessionSection with resolved messages', async () => {
    const childMessage = makeStoredMessage();
    const getChildMessages = vi.fn((id: string) => (id === 'child-1' ? [childMessage] : []));
    const renderPart = vi.fn();
    const onOpenChildSession = vi.fn<(sessionId: string, title: string) => void>();
    const part = makeToolPart('task', taskCompletedState);

    // No session manager scope here, so the live card resolves the accessor it
    // was handed once — the same child data the card subscribed for in the app.
    const { renderer, unmount } = await renderWithProviders(
      React.createElement(ToolPartRenderer, {
        part,
        getChildMessages,
        renderPart,
        onOpenChildSession,
      })
    );
    try {
      expect(getChildMessages).toHaveBeenCalledWith('child-1');
      const sections = renderer.root.findAllByType(ChildSessionSection);
      expect(sections).toHaveLength(1);
      expect(sections[0]?.props).toMatchObject({
        part,
        childMessages: [childMessage],
        onOpenChildSession,
      });
      expect(renderPart).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('routes a task part without a session id to ChildSessionSection with empty messages', async () => {
    const getChildMessages = vi.fn<() => StoredMessage[]>(() => []);
    const renderPart = vi.fn();
    const onOpenChildSession = vi.fn<(sessionId: string, title: string) => void>();

    const { renderer, unmount } = await renderWithProviders(
      React.createElement(ToolPartRenderer, {
        part: makeToolPart('task', completedState),
        getChildMessages,
        renderPart,
        onOpenChildSession,
      })
    );
    try {
      expect(getChildMessages).not.toHaveBeenCalled();
      const sections = renderer.root.findAllByType(ChildSessionSection);
      expect(sections).toHaveLength(1);
      expect(sections[0]?.props).toMatchObject({
        part: expect.objectContaining({ tool: 'task' }),
        childMessages: [],
        onOpenChildSession,
      });
      expect(renderPart).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('routes a task part without handlers to TaskToolCard', () => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ToolPartRenderer({ part: makeToolPart('task', taskCompletedState) });
    expect(findByType(root, TaskToolCard)).toHaveLength(1);
  });

  it('passes modelOptions through to ChildSessionSection for a task part', async () => {
    const childMessage = makeStoredMessage();
    const getChildMessages = vi.fn((id: string) => (id === 'child-1' ? [childMessage] : []));
    const renderPart = vi.fn();
    const onOpenChildSession = vi.fn<(sessionId: string, title: string) => void>();
    const part = makeToolPart('task', taskCompletedState);

    const { renderer, unmount } = await renderWithProviders(
      React.createElement(ToolPartRenderer, {
        part,
        getChildMessages,
        renderPart,
        onOpenChildSession,
        modelOptions,
      })
    );
    try {
      const sections = renderer.root.findAllByType(ChildSessionSection);
      expect(sections).toHaveLength(1);
      expect(sections[0]?.props).toMatchObject({ modelOptions });
    } finally {
      unmount();
    }
  });
});
