import { type Part, type ToolPart } from '@kilocode/cloud-agent-sdk';
import {
  createElement,
  type ReactElement,
  type ReactNode,
  type Ref,
  useImperativeHandle,
} from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PartDetailSheet } from './part-detail-sheet';
import { buildResultRowsModel, countResultRows } from './tool-list-model';
import type * as ToolListModel from './tool-list-model';

vi.mock('./tool-list-model', async importOriginal => {
  const actual = await importOriginal<typeof ToolListModel>();
  return {
    ...actual,
    buildResultRowsModel: vi.fn(actual.buildResultRowsModel),
    countResultRows: vi.fn(actual.countResultRows),
  };
});

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ background: '#000' }),
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: { getSessionToolPartDetail: { query: vi.fn() } },
    organizations: { cloudAgentNext: { getSessionToolPartDetail: { query: vi.fn() } } },
  },
  useTRPC: () => ({}),
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
const scrollMock = vi.hoisted(() => ({
  scrollToEnd: vi.fn<(params?: { animated?: boolean }) => void>(),
}));
vi.mock('react-native', () => ({
  ScrollView: (props: { children?: ReactNode; ref?: Ref<typeof scrollMock> }) => {
    useImperativeHandle(props.ref, () => scrollMock, []);
    return createElement('ScrollView', { ...props, ref: undefined });
  },
  Pressable: 'Pressable',
  View: 'View',
  Platform: { OS: 'ios' },
  I18nManager: { isRTL: false },
  Keyboard: { dismiss: vi.fn() },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'StateSurface' }));
vi.mock('./vanished-part-state', () => ({ VanishedPartState: 'VanishedPartState' }));
vi.mock('./tool-card-image-cache', () => ({
  isToolCardImagePending: () => false,
  useToolCardImageUri: () => undefined,
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/icons', () => ({
  Cpu: 'Cpu',
  Eye: 'Eye',
  FileDiff: 'FileDiff',
  FilePlus: 'FilePlus',
  FileSearch: 'FileSearch',
  FolderOpen: 'FolderOpen',
  Globe: 'Globe',
  ListTodo: 'ListTodo',
  Pencil: 'Pencil',
  Plug: 'Plug',
  Search: 'Search',
  Sparkles: 'Sparkles',
  Terminal: 'Terminal',
}));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return {
    Text: 'Text',
    TextClassContext: React.createContext<string | undefined>(undefined),
  };
});
vi.mock('@/components/ui/selectable-text', () => ({ SelectableText: 'SelectableText' }));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('react-native-gesture-handler', () => ({ ScrollView: 'ScrollView' }));
vi.mock('@/lib/tool-summary-translation/use-translated-tool-summary', () => ({
  useTranslatedToolSummary: (text: string) => text,
}));
vi.mock('./tool-part-detail-body', async () => {
  const React = await import('react');
  return {
    ToolPartDetailBody: function MockToolPartDetailBody(props: {
      part: ToolPart;
      resultModel?: unknown;
    }) {
      return React.createElement('ToolPartDetailBody', props);
    },
  };
});

function makeResultPart(tool: string, output: string, id = 'result-1'): ToolPart {
  return {
    id,
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    callID: `call-${id}`,
    tool,
    state: {
      status: 'completed',
      input: { pattern: 'needle' },
      output,
      title: tool,
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
}

function sheet(part: Part | null): ReactElement {
  return createElement(PartDetailSheet, { visible: true, part, onClose: vi.fn<() => void>() });
}

async function mountSheet(part: Part | null): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(sheet(part));
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

async function updateSheet(
  renderer: TestRenderer.ReactTestRenderer,
  part: Part | null
): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    renderer.update(sheet(part));
  });
}

function bodyResultModel(renderer: TestRenderer.ReactTestRenderer): unknown {
  const body = renderer.root.findAll(node => String(node.type) === 'ToolPartDetailBody')[0];
  if (!body) {
    throw new Error('ToolPartDetailBody not rendered');
  }
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return (body.props as { resultModel?: unknown }).resultModel;
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

describe('PartDetailSheet shared result-row projection', () => {
  beforeEach(() => {
    vi.mocked(buildResultRowsModel).mockClear();
    vi.mocked(countResultRows).mockClear();
  });

  it.each([
    ['glob', 'Found 2 files\nsrc/a.ts\nsrc/b.ts'],
    ['grep', 'Found 1 match\nsrc/a.ts:\n  Line 1: needle'],
    ['list', 'src/a.ts\nsrc/b.ts'],
  ] as const)(
    'builds one shared model for a completed %s part and reuses it on re-render',
    async (tool, output) => {
      const renderer = await mountSheet(makeResultPart(tool, output));

      expect(buildResultRowsModel).toHaveBeenCalledTimes(1);
      expect(buildResultRowsModel).toHaveBeenCalledWith(output, tool);
      expect(countResultRows).not.toHaveBeenCalled();
      const model = vi.mocked(buildResultRowsModel).mock.results[0]?.value;
      expect(bodyResultModel(renderer)).toBe(model);

      // A fresh part reference with the same tool and completed output keeps
      // the same memoized projection and does not rebuild or recount.
      await updateSheet(renderer, makeResultPart(tool, output));
      expect(buildResultRowsModel).toHaveBeenCalledTimes(1);
      expect(countResultRows).not.toHaveBeenCalled();
      expect(bodyResultModel(renderer)).toBe(model);

      await act(async () => {
        await Promise.resolve();
        renderer.unmount();
      });
    }
  );

  it('invalidates the memo when output, tool, or part changes', async () => {
    const part = makeResultPart('grep', 'Found 1 match\nsrc/a.ts:\n  Line 1: needle');
    const renderer = await mountSheet(part);
    const firstModel = bodyResultModel(renderer);
    expect(buildResultRowsModel).toHaveBeenCalledTimes(1);

    const changedOutput =
      'Found 2 matches\nsrc/a.ts:\n  Line 1: needle\nsrc/b.ts:\n  Line 2: needle';
    await updateSheet(renderer, makeResultPart('grep', changedOutput));
    expect(buildResultRowsModel).toHaveBeenCalledTimes(2);
    expect(buildResultRowsModel).toHaveBeenLastCalledWith(changedOutput, 'grep');
    expect(bodyResultModel(renderer)).not.toBe(firstModel);

    await updateSheet(renderer, makeResultPart('list', changedOutput));
    expect(buildResultRowsModel).toHaveBeenCalledTimes(3);
    expect(buildResultRowsModel).toHaveBeenLastCalledWith(changedOutput, 'list');

    await updateSheet(renderer, null);
    await updateSheet(renderer, makeResultPart('grep', changedOutput));
    expect(buildResultRowsModel).toHaveBeenCalledTimes(4);
    expect(countResultRows).not.toHaveBeenCalled();

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('renders non-empty result rows without the outer sheet ScrollView', async () => {
    const renderer = await mountSheet(
      makeResultPart('grep', 'Found 1 match\nsrc/a.ts:\n  Line 1: needle')
    );

    expect(renderer.root.findAll(node => String(node.type) === 'ScrollView')).toHaveLength(0);
    expect(renderer.root.findAll(node => String(node.type) === 'ToolPartDetailBody')).toHaveLength(
      1
    );

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('keeps existing scroll and centered paths for other states', async () => {
    const emptyRenderer = await mountSheet(makeResultPart('list', ''));
    expect(emptyRenderer.root.findAll(node => String(node.type) === 'ScrollView')).toHaveLength(1);
    await act(async () => {
      await Promise.resolve();
      emptyRenderer.unmount();
    });

    const captionOnlyRenderer = await mountSheet(makeResultPart('glob', 'No files found'));
    expect(
      captionOnlyRenderer.root.findAll(node => String(node.type) === 'CenteredState')
    ).toHaveLength(1);
    await act(async () => {
      await Promise.resolve();
      captionOnlyRenderer.unmount();
    });

    const runningRenderer = await mountSheet({
      ...makeResultPart('grep', 'Found 1 match\nsrc/a.ts:\n  Line 1: needle'),
      state: { status: 'running', input: { pattern: 'needle' }, time: { start: 1 } },
    });
    expect(runningRenderer.root.findAll(node => String(node.type) === 'ScrollView')).toHaveLength(
      1
    );
    await act(async () => {
      await Promise.resolve();
      runningRenderer.unmount();
    });
  });
});
