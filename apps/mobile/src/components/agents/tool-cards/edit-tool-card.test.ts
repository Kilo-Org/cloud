// oxlint-disable max-lines
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ToolDiffModel } from '../tool-diff-model';
import { EditToolCard, EditToolCardBody } from './edit-tool-card';
import * as React from 'react';
import type * as ReactI18next from 'react-i18next';

// `SelectableText` renders its read-only `TextInput` on iOS only; the walker
// below invokes it directly, so the mock names the platform the assertions read.
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, View: 'View', TextInput: 'TextInput' }));
vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});
vi.mock('@/components/ui/icons', () => ({ Pencil: 'Pencil' }));
// Real context so the shared `SelectableText` can call `useContext(TextClassContext)`.
vi.mock('@/components/ui/text', async () => {
  const { createContext } = await import('react');
  return {
    Text: 'Text',
    TextClassContext: createContext<string | undefined>(undefined),
  };
});
vi.mock('../bubble-text-selection-context', () => ({ useTranscriptTextSelectable: () => true }));
vi.mock('../mono-scroll-block', () => ({ MonoScrollBlock: 'MonoScrollBlock' }));
vi.mock('../fixed-part-row', () => ({ FixedPartRow: 'FixedPartRow' }));
vi.mock('../tool-diff-preview', () => ({ ToolDiffPreview: 'ToolDiffPreview' }));
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof React>();
  return {
    default: actual,
    ...actual,
    useMemo: <T>(fn: () => T): T => fn(),
    // `SelectableText` is invoked directly by the pure walker, outside a React
    // render, so the real `useContext` would throw on the null dispatcher.
    useContext: () => undefined,
  };
});

const { buildToolDiffModel } = vi.hoisted(() => ({ buildToolDiffModel: vi.fn() }));
vi.mock('../tool-diff-model', () => ({ buildToolDiffModel }));

const { getToolDisplay, toolPartHasDetails, openSpy } = vi.hoisted(() => ({
  getToolDisplay: vi.fn(),
  toolPartHasDetails: vi.fn(),
  openSpy: vi.fn(),
}));
vi.mock('../tool-card-display', () => ({ getToolDisplay, toolPartHasDetails }));
vi.mock('../open-part-detail-context', () => ({ useOpenPartDetail: () => openSpy }));

function makeEditPart(overrides: {
  oldString?: string;
  newString?: string;
  filePath?: string;
  status?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}): ToolPart {
  const input = {
    filePath: overrides.filePath ?? 'src/app.tsx',
    oldString: overrides.oldString ?? 'old',
    newString: overrides.newString ?? 'new',
  };
  const state: ToolPart['state'] =
    overrides.status === 'error'
      ? {
          status: 'error',
          input,
          error: overrides.error ?? 'failed',
          time: { start: 0, end: 1 },
        }
      : {
          status: 'completed',
          input,
          output: '',
          title: 'edit',
          metadata: overrides.metadata ?? {},
          time: { start: 0, end: 1 },
        };
  return {
    id: 'edit-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool: 'edit',
    state,
  };
}

function makeModel(): ToolDiffModel {
  return {
    lines: [
      { type: 'del', oldLine: 1, text: 'old', noNewlineAtEndOfFile: false },
      { type: 'add', newLine: 1, text: 'new', noNewlineAtEndOfFile: false },
    ],
    filePath: 'src/app.tsx',
    language: 'typescript',
    truncated: false,
    tool: 'edit',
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
      // Walk the rendered output of function components so their
      // children are visible to predicate matching.
      if (typeof value.type === 'function') {
        walk((value.type as React.FunctionComponent<unknown>)(props));
      }
      walk(props.children);
    }
  }
  walk(node);
  return matches;
}

const findByType = (root: React.ReactElement, type: string): React.ReactElement[] =>
  findAll(root, el => el.type === type);

function textContent(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(child => textContent(child)).join('');
  }
  if (React.isValidElement(node)) {
    return textContent((node.props as { children?: unknown }).children);
  }
  return '';
}

function findDiagnosticLines(root: React.ReactElement): React.ReactElement[] {
  return findAll(
    root,
    el =>
      el.type === 'Text' &&
      (el.props as { className?: string }).className === 'text-xs text-muted-foreground'
  );
}

describe('EditToolCard — fixed row', () => {
  beforeEach(() => {
    buildToolDiffModel.mockReset();
    getToolDisplay.mockReset();
    toolPartHasDetails.mockReset();
    openSpy.mockReset();
  });

  it('renders a FixedPartRow with the display projection and status', () => {
    getToolDisplay.mockReturnValue({ title: 'edit', subtitle: 'app.tsx' });
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCard({ part: makeEditPart({}) }) as unknown as React.ReactElement;
    const rows = findByType(root, 'FixedPartRow');
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) {
      throw new Error('row not found');
    }
    const rowProps = row.props as {
      icon: string;
      label: string;
      status: string;
      accessibilityLabel: string;
      badge?: unknown;
    };
    expect(rowProps).toMatchObject({
      icon: 'Pencil',
      label: 'app.tsx',
      status: 'completed',
      accessibilityLabel: 'agentChat.toolCard.accessibilityLabel',
    });
    expect(rowProps.badge).toBeUndefined();
  });

  it('wires onPress to openPartDetail with the part id when details exist', () => {
    getToolDisplay.mockReturnValue({ title: 'edit', subtitle: 'app.tsx' });
    toolPartHasDetails.mockReturnValue(true);
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCard({ part: makeEditPart({}) }) as unknown as React.ReactElement;
    const row = findByType(root, 'FixedPartRow')[0];
    if (!row) {
      throw new Error('row not found');
    }
    const onPress = (row.props as { onPress?: unknown }).onPress as () => void;
    expect(onPress).toBeTypeOf('function');
    onPress();
    expect(openSpy).toHaveBeenCalledWith('edit-1');
  });

  it('leaves onPress undefined when details do not exist', () => {
    getToolDisplay.mockReturnValue({ title: 'edit', subtitle: 'app.tsx' });
    toolPartHasDetails.mockReturnValue(false);
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCard({ part: makeEditPart({}) }) as unknown as React.ReactElement;
    const row = findByType(root, 'FixedPartRow')[0];
    if (!row) {
      throw new Error('row not found');
    }
    expect((row.props as { onPress?: unknown }).onPress).toBeUndefined();
  });

  it('forwards the display translatable provenance to the row', () => {
    getToolDisplay.mockReturnValue({ title: 'edit', subtitle: 'edit', translatable: false });
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCard({ part: makeEditPart({}) }) as unknown as React.ReactElement;
    const row = findByType(root, 'FixedPartRow')[0];
    if (!row) {
      throw new Error('row not found');
    }
    expect((row.props as { translatable?: unknown }).translatable).toBe(false);
  });
});

describe('EditToolCardBody — diff preview routing', () => {
  beforeEach(() => {
    buildToolDiffModel.mockReset();
  });

  it('renders ToolDiffPreview when the model exists', () => {
    const model = makeModel();
    buildToolDiffModel.mockReturnValue(model);
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCardBody({ part: makeEditPart({}) }) as unknown as React.ReactElement;
    const previews = findByType(root, 'ToolDiffPreview');
    expect(previews).toHaveLength(1);
  });

  it('passes the model and partId to ToolDiffPreview', () => {
    const model = makeModel();
    buildToolDiffModel.mockReturnValue(model);
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCardBody({ part: makeEditPart({}) }) as unknown as React.ReactElement;
    const preview = findByType(root, 'ToolDiffPreview')[0];
    expect(preview).toBeDefined();
    if (!preview) {
      throw new Error('preview not found');
    }
    expect((preview.props as { model: unknown }).model).toBe(model);
    expect((preview.props as { partId: unknown }).partId).toBe('edit-1');
  });

  it('renders MonoScrollBlock fallback when the model does not exist', () => {
    buildToolDiffModel.mockReturnValue(null);
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCardBody({
      part: makeEditPart({ oldString: 'old', newString: 'new' }),
    }) as unknown as React.ReactElement;
    expect(findByType(root, 'ToolDiffPreview')).toHaveLength(0);
    const blocks = findByType(root, 'MonoScrollBlock');
    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect((block.props as { maxLength?: unknown }).maxLength).toBeUndefined();
    }
  });

  it('renders no body when the model does not exist and strings are empty', () => {
    buildToolDiffModel.mockReturnValue(null);
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCardBody({
      part: makeEditPart({ oldString: '', newString: '' }),
    }) as unknown as React.ReactElement;
    expect(findByType(root, 'ToolDiffPreview')).toHaveLength(0);
    expect(findByType(root, 'MonoScrollBlock')).toHaveLength(0);
  });

  it('preserves the error block when the model exists', () => {
    const model = makeModel();
    buildToolDiffModel.mockReturnValue(model);
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCardBody({
      part: makeEditPart({ status: 'error', error: 'something went wrong' }),
    }) as unknown as React.ReactElement;
    const texts = findAll(
      root,
      el =>
        el.type === 'TextInput' && (el.props as { value?: string }).value === 'something went wrong'
    );
    expect(texts).toHaveLength(1);
  });

  it('preserves the error block when the model does not exist', () => {
    buildToolDiffModel.mockReturnValue(null);
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCardBody({
      part: makeEditPart({
        oldString: 'old',
        newString: 'new',
        status: 'error',
        error: 'edit failed',
      }),
    }) as unknown as React.ReactElement;
    const texts = findAll(
      root,
      el => el.type === 'TextInput' && (el.props as { value?: string }).value === 'edit failed'
    );
    expect(texts).toHaveLength(1);
  });
});

describe('EditToolCardBody — file diagnostics', () => {
  beforeEach(() => {
    buildToolDiffModel.mockReset();
    buildToolDiffModel.mockReturnValue(null);
  });

  it('renders severity-1 diagnostics with 1-based coordinates and omits warnings', () => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCardBody({
      part: makeEditPart({
        metadata: {
          filediff: { file: 'src/app.tsx' },
          diagnostics: {
            'src/app.tsx': [
              {
                severity: 1,
                message: '  first error  ',
                range: { start: { line: 1, character: 2 } },
              },
              { severity: 1, message: 'second error' },
              { severity: 2, message: 'filtered warning' },
            ],
          },
        },
      }),
    }) as unknown as React.ReactElement;

    const lines = findDiagnosticLines(root);
    expect(lines.map(line => textContent(line))).toEqual([
      'Error \u2066[2:3]\u2069 \u2066first error\u2069',
      'Error \u2066second error\u2069',
    ]);
  });

  it('caps diagnostics at three and truncates long messages', () => {
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCardBody({
      part: makeEditPart({
        metadata: {
          filediff: { file: 'src/app.tsx' },
          diagnostics: {
            'src/app.tsx': [
              { severity: 1, message: 'x'.repeat(401) },
              { severity: 1, message: 'second' },
              { severity: 1, message: 'third' },
              { severity: 1, message: 'fourth' },
            ],
          },
        },
      }),
    }) as unknown as React.ReactElement;

    const lines = findDiagnosticLines(root);
    expect(lines).toHaveLength(3);
    expect(textContent(lines[0])).toBe(`Error \u2066${'x'.repeat(400)}…\u2069`);
    expect(lines.map(line => textContent(line)).join(' ')).not.toContain('fourth');
  });

  it('ignores diagnostics inherited from Object.prototype', () => {
    const filePath = 'inherited-diagnostics';
    // oxlint-disable-next-line no-extend-native -- exercises prototype-safe lookup on a plain object
    Object.defineProperty(Object.prototype, filePath, {
      configurable: true,
      value: [{ severity: 1, message: 'inherited' }],
    });
    try {
      // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
      const root = EditToolCardBody({
        part: makeEditPart({
          filePath,
          metadata: { filediff: { file: filePath }, diagnostics: {} },
        }),
      }) as unknown as React.ReactElement;

      expect(findDiagnosticLines(root)).toHaveLength(0);
    } finally {
      Reflect.deleteProperty(Object.prototype, filePath);
    }
  });
});

describe('EditToolCardBody — tolerant input projection', () => {
  beforeEach(() => {
    buildToolDiffModel.mockReset();
    buildToolDiffModel.mockReturnValue(null);
  });

  it('renders the valid fallback string when the sibling field has the wrong type', () => {
    const base = makeEditPart({ oldString: 'old', newString: 'new' });
    const part: ToolPart = {
      ...base,
      state: {
        ...base.state,
        input: { filePath: 'src/app.tsx', oldString: 42, newString: 'new' },
      },
    };
    // eslint-disable-next-line new-cap, react-compiler-runtime/react-compiler-runtime -- direct function call
    const root = EditToolCardBody({ part }) as unknown as React.ReactElement;
    const blocks = findByType(root, 'MonoScrollBlock');
    expect(blocks.map(block => (block.props as { content?: string }).content)).toEqual(['new']);
  });
});
