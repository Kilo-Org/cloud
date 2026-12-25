import { createElement, type ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SnippetsSheet } from './snippets-sheet';

const state = vi.hoisted(() => ({
  useSnippets: vi.fn(),
  snippets: [] as { id: string; hostId: string | null; label: string; command: string }[],
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: object) => (options ? `${key} ${JSON.stringify(options)}` : key),
  }),
}));
vi.mock('react-native', () => ({ Pressable: 'Pressable', ScrollView: 'ScrollView', View: 'View' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/sheet', () => ({
  Sheet: ({
    visible,
    children,
  }: {
    visible: boolean;
    onClose: () => void;
    children?: React.ReactNode;
  }) => (visible ? createElement('Sheet', null, children) : null),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({ Settings2: 'Settings2' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ ROW_TARGET_CLASS: '', STATE_ACTION_CLASS: '' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({ foreground: '#000' }) }));
vi.mock('@/lib/ssh/use-ssh', () => ({ useSshSnippets: state.useSnippets }));

let mounted: ReactTestRenderer | undefined = undefined;

beforeEach(() => {
  state.useSnippets.mockReset();
  state.snippets = [
    { id: 'global', hostId: null, label: 'Global', command: 'echo global' },
    { id: 'host', hostId: 'host-1', label: 'Host', command: 'echo host' },
    { id: 'other', hostId: 'host-2', label: 'Other', command: 'echo other' },
  ];
  state.useSnippets.mockReturnValue({
    data: state.snippets,
    isPending: false,
    isError: false,
  });
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
});

function tree(
  visible: boolean,
  onSelect: (snippet: unknown) => void = vi.fn<(snippet: unknown) => void>()
): ReactElement {
  return createElement(SnippetsSheet, {
    visible,
    hostId: 'host-1',
    onSelect,
    onManage: vi.fn<() => void>(),
    onClose: vi.fn<() => void>(),
  });
}

function mount(visible: boolean, onSelect?: (snippet: unknown) => void) {
  const held: { current: ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    held.current = TestRenderer.create(tree(visible, onSelect));
  });
  if (held.current === undefined) {
    throw new Error('SnippetsSheet did not mount');
  }
  mounted = held.current;
  return mounted;
}

function snippetLabels(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAllByType('Pressable')
    .map(node => node.props.accessibilityLabel)
    .filter(
      (label): label is string => typeof label === 'string' && label.startsWith('ssh.snippets.send')
    );
}

it('defers snippet queries and rows while the sheet is closed', () => {
  const renderer = mount(false);
  expect(state.useSnippets).not.toHaveBeenCalled();
  expect(snippetLabels(renderer)).toEqual([]);

  act(() => {
    renderer.update(tree(false));
  });
  expect(state.useSnippets).not.toHaveBeenCalled();
  expect(snippetLabels(renderer)).toEqual([]);
});

it('loads snippets, filters to the host, and sends the chosen one once opened', () => {
  const onSelect = vi.fn<(snippet: unknown) => void>();
  const renderer = mount(true, onSelect);

  expect(state.useSnippets).toHaveBeenCalledTimes(1);
  const labels = snippetLabels(renderer);
  expect(labels).toEqual([
    'ssh.snippets.send {"label":"Global"}',
    'ssh.snippets.send {"label":"Host"}',
  ]);

  const row = renderer.root
    .findAllByType('Pressable')
    .find(node => node.props.accessibilityLabel === 'ssh.snippets.send {"label":"Host"}');
  if (row === undefined) {
    throw new Error('the host snippet row did not render');
  }
  act(() => {
    (row.props.onPress as () => void)();
  });
  expect(onSelect).toHaveBeenCalledWith(state.snippets[1]);
});

it('stops querying and renders no rows again after closing', () => {
  const renderer = mount(true);
  expect(state.useSnippets).toHaveBeenCalledTimes(1);

  act(() => {
    renderer.update(tree(false));
  });
  expect(snippetLabels(renderer)).toEqual([]);

  act(() => {
    renderer.update(tree(false));
  });
  expect(state.useSnippets).toHaveBeenCalledTimes(1);
});
