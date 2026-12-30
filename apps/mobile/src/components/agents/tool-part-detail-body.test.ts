import { type FilePart, type ToolPart } from '@kilocode/cloud-agent-sdk';
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReactI18next from 'react-i18next';

import { ToolPartDetailBody } from './tool-part-detail-body';
import { SuggestToolCardBody } from './suggest-tool-card';
import { CANONICAL_TOOL_NAMES, type CanonicalToolName } from './tool-presentation';
import { shouldCenterPartDetail } from './part-detail-model';
import {
  BashToolCardBody,
  EditToolCardBody,
  GenericToolCardBody,
  GlobToolCardBody,
  GrepToolCardBody,
  ListToolCardBody,
  PatchToolCardBody,
  ReadToolCardBody,
  TaskToolCardBody,
  TodoToolCardBody,
  WebSearchToolCardBody,
  WriteToolCardBody,
} from './tool-cards';
import { BashToolCardBody as RealBashToolCardBody } from './tool-cards/bash-tool-card';

vi.mock('react-native', () => ({
  View: 'View',
  // The bash command pins its direction, which reads the interface direction.
  I18nManager: { isRTL: false },
}));
vi.mock('./suggest-tool-card', () => ({ SuggestToolCardBody: 'SuggestToolCardBody' }));
vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/selectable-text', () => ({ SelectableText: 'SelectableText' }));
vi.mock('@/components/ui/icons', () => ({ Terminal: 'Terminal' }));
vi.mock('./bubble-text-selection-context', () => ({
  useTranscriptTextSelectable: () => true,
}));
vi.mock('./mono-scroll-block', () => ({ MonoScrollBlock: 'MonoScrollBlock' }));
vi.mock('./fixed-part-row', () => ({ FixedPartRow: 'FixedPartRow' }));
vi.mock('./tool-card-display', () => ({
  getToolDisplay: vi.fn(),
  toolPartHasDetails: vi.fn(),
}));
vi.mock('./tool-card-image-attachments', () => ({
  ToolCardImageAttachments: 'ToolCardImageAttachments',
}));
vi.mock('./tool-card-file-attachments', () => ({
  ToolCardFileAttachments: 'ToolCardFileAttachments',
}));

const { getToolImageAttachments, getToolFileAttachments } = vi.hoisted(() => ({
  getToolImageAttachments: vi.fn<() => FilePart[]>(() => []),
  getToolFileAttachments: vi.fn<() => FilePart[]>(() => []),
}));
vi.mock('./tool-card-attachments', () => ({ getToolImageAttachments, getToolFileAttachments }));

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

const completedState: Extract<ToolPart['state'], { status: 'completed' }> = {
  status: 'completed',
  input: { command: 'echo hi' },
  output: 'hi',
  title: 'bash',
  metadata: {},
  time: { start: 1, end: 2 },
};

const runningState: Extract<ToolPart['state'], { status: 'running' }> = {
  status: 'running',
  input: { command: 'echo hi' },
  time: { start: 1 },
};

const pendingState: Extract<ToolPart['state'], { status: 'pending' }> = {
  status: 'pending',
  input: { command: 'echo hi' },
  raw: '',
};

const errorState: Extract<ToolPart['state'], { status: 'error' }> = {
  status: 'error',
  input: {},
  error: 'boom',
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

function makeFilePart(id: string, mime: string): FilePart {
  return {
    id,
    sessionID: 's1',
    messageID: 'm1',
    type: 'file',
    mime,
    url: '',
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
      walk((value.props as Record<string, unknown>).children);
    }
  }
  walk(node);
  return matches;
}

function findByType(node: unknown, type: string | ToolBody): React.ReactElement[] {
  return findAll(node, el => el.type === type);
}

function orderedTypes(node: unknown): React.ReactElement['type'][] {
  return findAll(node, () => true).map(el => el.type);
}

const textChildren = (el: React.ReactElement): unknown =>
  (el.props as { children?: unknown }).children;

/** Join JSX children so `$ {command}` renders as one comparable string. */
function renderedText(el: React.ReactElement): string {
  const children = textChildren(el);
  if (Array.isArray(children)) {
    return children.filter(child => typeof child === 'string').join('');
  }
  return typeof children === 'string' ? children : '';
}

type ToolBody = React.ComponentType<{ part: ToolPart }>;

const bodyByTool: Record<CanonicalToolName, ToolBody> = {
  read: ReadToolCardBody,
  edit: EditToolCardBody,
  write: WriteToolCardBody,
  bash: BashToolCardBody,
  glob: GlobToolCardBody,
  grep: GrepToolCardBody,
  websearch: WebSearchToolCardBody,
  list: ListToolCardBody,
  patch: PatchToolCardBody,
  todoread: TodoToolCardBody,
  task: TaskToolCardBody,
  suggest: SuggestToolCardBody,
};

const routingTable: [CanonicalToolName, ToolBody][] = CANONICAL_TOOL_NAMES.map(tool => [
  tool,
  bodyByTool[tool],
]);

describe('ToolPartDetailBody routing', () => {
  beforeEach(() => {
    getToolImageAttachments.mockReturnValue([]);
    getToolFileAttachments.mockReturnValue([]);
  });

  it.each(routingTable)('routes tool %s to its body component', (tool, body) => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ToolPartDetailBody({ part: makeToolPart(tool, completedState) });
    expect(findByType(root, body)).toHaveLength(1);
  });

  it.each(['glob', 'grep', 'list'] as const)('forwards a result model to the %s body', tool => {
    const resultModel = { caption: undefined, rows: [], truncated: false };
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ToolPartDetailBody({ part: makeToolPart(tool, completedState), resultModel });
    const bodies = findByType(root, routingTable.find(([n]) => n === tool)?.[1] as ToolBody);
    expect(bodies).toHaveLength(1);
    expect((bodies[0] as { props: { resultModel?: unknown } }).props.resultModel).toBe(resultModel);
  });

  it('forwards a shared read display and todo model to their bodies including cached nulls', () => {
    const readDisplay = {
      path: 'src/main.ts',
      text: 'const x = 1;',
      lineStart: 1,
      lineEnd: 1,
      totalLines: 1,
      truncated: false,
    };
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const readRoot = ToolPartDetailBody({
      part: makeToolPart('read', completedState),
      readDisplay,
    });
    const readBodies = findByType(readRoot, ReadToolCardBody);
    expect(readBodies).toHaveLength(1);
    const readProps = readBodies[0]?.props as { readDisplay?: unknown } | undefined;
    expect(readProps?.readDisplay).toBe(readDisplay);

    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const todoRoot = ToolPartDetailBody({
      part: makeToolPart('todoread', completedState),
      todoModel: null,
    });
    const todoBodies = findByType(todoRoot, TodoToolCardBody);
    expect(todoBodies).toHaveLength(1);
    const todoProps = todoBodies[0]?.props as { todoModel?: unknown } | undefined;
    expect(todoProps?.todoModel).toBeNull();
  });

  it('routes unknown tools to the generic body', () => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ToolPartDetailBody({ part: makeToolPart('some-new-tool', completedState) });
    expect(findByType(root, GenericToolCardBody)).toHaveLength(1);
  });

  it('renders attachments above the body and forwards decode-failure props', () => {
    getToolImageAttachments.mockReturnValue([makeFilePart('img-1', 'image/png')]);
    getToolFileAttachments.mockReturnValue([makeFilePart('file-1', 'application/pdf')]);
    const part = makeToolPart('bash', completedState);
    const onImageError = vi.fn<(uri: string) => void>();
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = ToolPartDetailBody({ part, imageFailed: true, onImageError });
    expect(orderedTypes(root)).toEqual([
      'View',
      'ToolCardImageAttachments',
      'ToolCardFileAttachments',
      'BashToolCardBody',
    ]);
    expect(findByType(root, 'ToolCardImageAttachments')[0]?.props).toEqual({
      part,
      imageFailed: true,
      onImageError,
    });
  });
});

describe('ToolPartDetailBody status line', () => {
  beforeEach(() => {
    getToolImageAttachments.mockReturnValue([]);
    getToolFileAttachments.mockReturnValue([]);
  });

  const statusLines = (root: React.ReactNode) =>
    findAll(
      root,
      el =>
        el.type === 'Text' &&
        (textChildren(el) === 'agentChat.partDetail.pending' ||
          textChildren(el) === 'agentChat.partDetail.running')
    ).map(el => textChildren(el));

  it.each([
    ['running', runningState, ['agentChat.partDetail.running']],
    ['pending', pendingState, ['agentChat.partDetail.pending']],
    ['completed', completedState, []],
    ['error', errorState, []],
  ] satisfies [string, ToolPart['state'], string[]][])(
    'renders status lines for a %s part',
    (_name, state, expected) => {
      // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
      const root = ToolPartDetailBody({ part: makeToolPart('bash', state) });
      expect(statusLines(root)).toEqual(expected);
    }
  );
});

describe('ToolPartDetailBody error placement', () => {
  beforeEach(() => {
    getToolImageAttachments.mockReturnValue([]);
    getToolFileAttachments.mockReturnValue([]);
  });

  it.each(routingTable.filter(([tool]) => tool !== 'suggest'))(
    'centers an error-only %s body',
    tool => {
      expect(shouldCenterPartDetail(makeToolPart(tool, errorState), false)).toBe(true);
    }
  );

  it('centers an error-only generic body', () => {
    expect(shouldCenterPartDetail(makeToolPart('custom_tool', errorState), false)).toBe(true);
  });

  it.each([
    ['bash', { command: 'pwd' }],
    ['edit', { oldString: 'old' }],
    ['edit', { newString: 'new' }],
    ['patch', { patchText: 'patch' }],
    ['apply_patch', { patchText: 'patch' }],
    ['custom_tool', { query: 'data' }],
    ['write', { content: 'file' }],
    ['todoread', { todos: [{ content: 'Task' }] }],
    ['todowrite', { todos: [{ content: 'Task' }] }],
  ] satisfies [string, Record<string, unknown>][])(
    'keeps a %s error inline with content',
    (tool, input) => {
      expect(shouldCenterPartDetail(makeToolPart(tool, { ...errorState, input }), false)).toBe(
        false
      );
    }
  );
});

describe('BashToolCardBody streaming contract', () => {
  it('renders the $ command block while running with a short command', () => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = RealBashToolCardBody({ part: makeToolPart('bash', runningState) });
    const commands = findAll(
      root,
      el => el.type === 'SelectableText' && renderedText(el) === '$ echo hi'
    );
    expect(commands).toHaveLength(1);
  });
});
