/* eslint-disable typescript-eslint/no-deprecated -- react-test-renderer is the DOM-free renderer used to mount React/RN trees under vitest (same pattern as src/test/render-with-providers.tsx) */
/* eslint-disable max-lines -- the FlashList viewport harness and the stale-cell recovery cases share one sheet mock */
import '@/i18n';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import {
  type ComponentType,
  createElement,
  Fragment,
  type ReactElement,
  type ReactNode,
} from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setConfig } from '@/lib/tool-summary-translation/tool-summary-translation-runtime';

import { FixedPartRow } from './fixed-part-row';
import { ToolRunSheet } from './tool-run-sheet';

/** One gateway request, so the assertions can read the summaries it carried. */
type TranslationRequest = { texts: readonly string[]; targetLanguage: string; model: string };

const { requestMock, readMock, writeMock } = vi.hoisted(() => ({
  requestMock: vi.fn<(request: TranslationRequest) => Promise<(string | null)[]>>(),
  readMock: vi.fn(),
  writeMock: vi.fn(),
}));

/** The mounted viewport keeps only its first window of rows. */
const FLASH_LIST_VIEWPORT_ROWS = 12;

type FlashListMockProps = {
  data?: readonly (ToolPart | undefined)[];
  renderItem?: (info: { item: ToolPart | undefined; index: number }) => ReactNode;
  keyExtractor?: (item: ToolPart | undefined, index: number) => string;
  ListHeaderComponent?: ReactNode;
  ListFooterComponent?: ReactNode;
  ItemSeparatorComponent?: ComponentType | null;
};

const flashListMock = vi.hoisted(() => (props: FlashListMockProps) => {
  const data = props.data ?? [];
  const visible = data.slice(0, FLASH_LIST_VIEWPORT_ROWS);
  const children: ReactNode[] = [];
  if (props.ListHeaderComponent) {
    children.push(createElement(Fragment, { key: 'header' }, props.ListHeaderComponent));
  }
  for (const [index, item] of visible.entries()) {
    children.push(
      createElement(
        Fragment,
        // Key by slot so a replaced item recycles the same cell fiber, the
        // way FlashList reuses cells across data changes.
        { key: index },
        props.renderItem?.({ item, index }) ?? null
      )
    );
    if (index < visible.length - 1 && props.ItemSeparatorComponent) {
      children.push(
        createElement(
          Fragment,
          { key: `separator-${index}` },
          createElement(props.ItemSeparatorComponent)
        )
      );
    }
  }
  if (props.ListFooterComponent) {
    children.push(createElement(Fragment, { key: 'footer' }, props.ListFooterComponent));
  }
  return createElement('FlashList', props, ...children);
});

vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));

vi.mock('@/lib/tool-summary-translation/tool-summary-translation-client', () => ({
  requestToolSummaryTranslations: requestMock,
}));
// The encrypted-KV cache is a native module, loaded by the runtime's dynamic
// import; mock it the same way as the client so the suite stays native-free and
// hydration settles before the batch window closes.
vi.mock('@/lib/persist/tool-summary-translation-cache', () => ({
  readToolSummaryTranslations: readMock,
  writeToolSummaryTranslations: writeMock,
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    background: '#000000',
    foreground: '#ffffff',
    mutedForeground: '#999999',
    destructive: '#BE4E3F',
  }),
}));
vi.mock('react-native', () => ({
  Modal: 'Modal',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
  View: 'View',
  Platform: { OS: 'ios' },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'StateSurface' }));
// The vanished body is its own component with its own suite; here it is a
// sentinel so the sheet's branch is what the assertions read.
vi.mock('./vanished-part-state', () => ({ VanishedPartState: 'VanishedPartState' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/eyebrow', () => ({ Eyebrow: 'Eyebrow' }));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalChevronRight: 'DirectionalChevronRight',
}));
// The Flow-sourced react-native runtime cannot parse under vitest, so the icon
// module is stubbed with sentinels; the sheet only reads the mappings.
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
  Rows3: 'Rows3',
  Search: 'Search',
  Sparkles: 'Sparkles',
  Terminal: 'Terminal',
  XCircle: 'XCircle',
}));

function makePart(id: string, tool: string, input: Record<string, unknown>): ToolPart {
  return {
    id,
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    callID: `call-${id}`,
    tool,
    state: {
      status: 'completed',
      input,
      output: '',
      title: tool,
      metadata: {},
      time: { start: 0, end: 1 },
    },
  };
}

/** Three parts with distinct labels: app.ts, List files, new-file.ts. */
const PARTS: ToolPart[] = [
  makePart('t1', 'read', { filePath: '/repo/app.ts' }),
  makePart('t2', 'bash', { description: 'List files' }),
  makePart('t3', 'write', { filePath: 'new-file.ts' }),
];

/** A tool part that arrived with no state: there is no status to read, so its row throws. */
function malformedPart(id: string): ToolPart {
  return { ...makePart(id, 'read', {}), state: null as unknown as ToolPart['state'] };
}

function sheetElement(
  parts: readonly ToolPart[],
  onOpenPart: (partId: string) => void
): ReactElement {
  return createElement(ToolRunSheet, {
    visible: true,
    parts,
    onClose: vi.fn<() => void>(),
    onOpenPart,
  });
}

async function mountSheet(
  parts: readonly ToolPart[],
  onOpenPart: (partId: string) => void = vi.fn()
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(sheetElement(parts, onOpenPart));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function propOf(instance: TestRenderer.ReactTestInstance, key: string): unknown {
  /* eslint-disable-next-line typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
  return instance.props[key];
}

function rowPress(instance: TestRenderer.ReactTestInstance): void {
  (propOf(instance, 'onPress') as () => void)();
}

function textsOf(root: TestRenderer.ReactTestInstance): unknown[] {
  return root
    .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text')
    .map(node => propOf(node, 'children'));
}

const MODEL = { id: 'kilo-auto/small', name: 'Auto Small' };

/** Longer than the runtime's 40 ms batch window plus the mocked import/request. */
async function settleTranslation(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- sequential macrotask flushes settle the batch window, the dynamic import and the request
      await new Promise<void>(resolve => {
        setTimeout(resolve, 20);
      });
    }
  });
}

describe('ToolRunSheet mounted', () => {
  beforeEach(() => {
    requestMock.mockReset();
    readMock.mockReset();
    writeMock.mockReset();
    readMock.mockResolvedValue([]);
    writeMock.mockResolvedValue(undefined);
    setConfig({ enabled: false, model: MODEL });
  });

  it('lists every tool call of the run in order with each part own label', async () => {
    const renderer = await mountSheet(PARTS);

    const rows = renderer.root.findAllByType(FixedPartRow);
    expect(rows).toHaveLength(3);
    expect(rows.map(row => propOf(row, 'label'))).toEqual(['app.ts', 'List files', 'new-file.ts']);

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('forwards the pressed row part id to onOpenPart', async () => {
    const onOpenPart = vi.fn<(partId: string) => void>();
    const renderer = await mountSheet(PARTS, onOpenPart);

    const rows = renderer.root.findAllByType(FixedPartRow);
    const second = rows[1];
    if (!second) {
      throw new Error('second row not found');
    }
    await act(async () => {
      await Promise.resolve();
      rowPress(second);
    });

    expect(onOpenPart).toHaveBeenCalledTimes(1);
    expect(onOpenPart).toHaveBeenCalledWith('t2');

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('keeps the sheet alive when one row cannot render', async () => {
    const renderer = await mountSheet([
      makePart('t1', 'read', { filePath: '/repo/app.ts' }),
      malformedPart('bad'),
      makePart('t3', 'write', { filePath: 'new-file.ts' }),
    ]);

    expect(renderer.root.findAllByType(FixedPartRow)).toHaveLength(2);
    expect(textsOf(renderer.root)).toContain('Failed to render content');

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('shows the shared vanished-part state and no rows when the run is empty', async () => {
    const renderer = await mountSheet([]);

    expect(renderer.root.findAllByType(FixedPartRow)).toHaveLength(0);
    expect(
      renderer.root.findAll(
        node => typeof node.type === 'string' && (node.type as string) === 'VanishedPartState'
      )
    ).toHaveLength(1);

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('virtualizes long runs through FlashList instead of mounting every row', async () => {
    const longParts = Array.from({ length: 120 }, (_, index) =>
      makePart(`p${index}`, 'read', { filePath: `/repo/file-${index}.ts` })
    );
    const renderer = await mountSheet(longParts);

    const lists = renderer.root.findAll(node => String(node.type) === 'FlashList');
    expect(lists).toHaveLength(1);
    const list = lists[0];
    if (!list) {
      throw new Error('FlashList not found');
    }
    expect(propOf(list, 'nestedScrollEnabled')).toBe(true);
    expect(propOf(list, 'maintainVisibleContentPosition')).toEqual({ disabled: true });
    expect(renderer.root.findAll(node => String(node.type) === 'ScrollView')).toHaveLength(0);
    expect(renderer.root.findAllByType(FixedPartRow)).toHaveLength(FLASH_LIST_VIEWPORT_ROWS);

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('tolerates stale FlashList indices past a shortened parts array', async () => {
    const renderer = await mountSheet(PARTS);
    const list = renderer.root.findAll(node => String(node.type) === 'FlashList')[0];
    if (!list) {
      throw new Error('FlashList not found');
    }
    const keyExtractor = propOf(list, 'keyExtractor') as (
      item: ToolPart | undefined,
      index: number
    ) => string;
    const renderItem = propOf(list, 'renderItem') as (info: {
      item: ToolPart | undefined;
      index: number;
    }) => ReactNode;

    expect(keyExtractor(PARTS[0], 0)).toBe('t1');
    expect(keyExtractor(undefined, 99)).toBe('99');
    expect(renderItem({ item: undefined, index: 99 })).toBeNull();

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('recovers a recycled cell when a malformed part is replaced by a healthy one', async () => {
    const onOpenPart = vi.fn<(partId: string) => void>();
    const renderer = await mountSheet([malformedPart('bad')], onOpenPart);
    expect(textsOf(renderer.root)).toContain('Failed to render content');

    await act(async () => {
      await Promise.resolve();
      renderer.update(
        sheetElement([makePart('t1', 'read', { filePath: '/repo/app.ts' })], onOpenPart)
      );
    });

    expect(textsOf(renderer.root)).not.toContain('Failed to render content');
    const rows = renderer.root.findAllByType(FixedPartRow);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) {
      throw new Error('row not found');
    }
    expect(propOf(row, 'label')).toBe('app.ts');

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('translates the row own summary, exactly as the session page shows it', async () => {
    requestMock.mockResolvedValue(['Dateien auflisten']);
    setConfig({ enabled: true, model: MODEL });
    const renderer = await mountSheet([makePart('t1', 'bash', { description: 'List files' })]);
    await settleTranslation();

    expect(textsOf(renderer.root)).toContain('Dateien auflisten');
    expect(requestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        texts: ['List files'],
        targetLanguage: 'en',
        model: MODEL.id,
      })
    );

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });
});
