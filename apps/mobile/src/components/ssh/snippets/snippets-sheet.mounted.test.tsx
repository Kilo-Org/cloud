import { createElement, type ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { displaySafeText } from '@kilocode/app-shared/display-text';

import { isolateLtrBidiText } from '@/lib/bidi';
import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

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
  state.useSnippets.mockImplementation(() => ({
    data: state.snippets,
    isPending: false,
    isError: false,
  }));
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

function snippetRow(renderer: ReactTestRenderer, label: string) {
  const expected = `ssh.snippets.send ${JSON.stringify({ label })}`;
  const row = renderer.root
    .findAllByType('Pressable')
    .find(node => node.props.accessibilityLabel === expected);
  if (row === undefined) {
    throw new Error(`no row for ${label}`);
  }
  return row;
}

function press(node: ReactTestInstance) {
  act(() => {
    (node.props.onPress as () => void)();
  });
}

function buttonAt(renderer: ReactTestRenderer, index: number): ReactTestInstance {
  const button = renderer.root.findAllByType('Button')[index];
  if (button === undefined) {
    throw new Error(`no button at index ${index}`);
  }
  return button;
}

it('renders the entire escaped command without truncating or clipping rows', () => {
  const command = 'echo one\necho \u202Etwo\u001B[31m';
  const label = 'Multi \u202Elabel';
  state.snippets = [{ id: 'global', hostId: null, label, command }];
  const renderer = mount(true);

  const row = snippetRow(renderer, displaySafeText(label));
  const className: unknown = row.props.className;
  if (typeof className !== 'string') {
    throw new Error('row has no className');
  }
  expect(className).toContain('min-h-14');
  expect(className.split(' ')).not.toContain('h-14');
  expect(row.props.accessibilityHint).toBe(isolateLtrBidiText(displaySafeText(command)));

  const texts = row.findAllByType('Text');
  expect(texts.map(node => node.props.children)).toEqual([
    isolateLtrBidiText(displaySafeText(label)),
    isolateLtrBidiText(displaySafeText(command)),
  ]);
  expect(texts.every(node => node.props.numberOfLines === undefined)).toBe(true);
});

it.each([
  ['line feed', 'echo one\necho two'],
  ['carriage return', 'echo hello\r'],
  ['carriage return and line feed', 'echo one\r\necho two'],
  ['line separator', 'echo one\u2028echo two'],
  ['paragraph separator', 'echo one\u2029echo two'],
  ['bidirectional format character', 'echo \u202Eevil'],
  ['terminal control character', 'echo \u001B[31mred'],
])('requires confirmation before sending a command with a %s', (_name, command) => {
  state.snippets = [{ id: 'global', hostId: null, label: 'Danger', command }];
  const onSelect = vi.fn<(snippet: unknown) => void>();
  const renderer = mount(true, onSelect);

  press(snippetRow(renderer, 'Danger'));

  expect(onSelect).not.toHaveBeenCalled();
  const buttons = renderer.root.findAllByType('Button');
  expect(buttons).toHaveLength(2);
  const displayed = renderer.root
    .findAllByType('Text')
    .map(node => node.props.children)
    .filter((text): text is string => typeof text === 'string');
  expect(displayed).toContain(isolateLtrBidiText(displaySafeText(command)));

  press(buttonAt(renderer, 1));
  expect(onSelect).toHaveBeenCalledTimes(1);
  expect(onSelect).toHaveBeenCalledWith(state.snippets[0]);
});

it('cancels a pending confirmation without sending', () => {
  state.snippets = [{ id: 'global', hostId: null, label: 'Multi', command: 'echo one\necho two' }];
  const onSelect = vi.fn<(snippet: unknown) => void>();
  const renderer = mount(true, onSelect);

  press(snippetRow(renderer, 'Multi'));
  expect(onSelect).not.toHaveBeenCalled();

  press(buttonAt(renderer, 0));

  expect(onSelect).not.toHaveBeenCalled();
  expect(renderer.root.findAllByType('Button')).toHaveLength(0);
  expect(snippetRow(renderer, 'Multi')).toBeDefined();
});

it('sends the snapshotted snippet after confirmation even if the store changes', () => {
  const command = 'echo one\necho two';
  const snapshot = { id: 'global', hostId: null, label: 'Multi', command };
  state.snippets = [snapshot];
  const onSelect = vi.fn<(snippet: unknown) => void>();
  const renderer = mount(true, onSelect);

  press(snippetRow(renderer, 'Multi'));
  state.snippets = [{ ...snapshot, command: 'echo changed' }];
  act(() => {
    renderer.update(tree(true, onSelect));
  });

  press(buttonAt(renderer, 1));
  expect(onSelect).toHaveBeenCalledWith(snapshot);
});

it('clears pending confirmation when the sheet is closed from the header', () => {
  state.snippets = [{ id: 'global', hostId: null, label: 'Multi', command: 'echo one\necho two' }];
  const onSelect = vi.fn<(snippet: unknown) => void>();
  const renderer = mount(true, onSelect);
  press(snippetRow(renderer, 'Multi'));
  expect(renderer.root.findAllByType('Button')).toHaveLength(2);

  const header = renderer.root.findByType('SheetHeader');
  act(() => {
    (header.props.onDone as () => void)();
  });
  expect(onSelect).not.toHaveBeenCalled();
  expect(renderer.root.findAllByType('Button')).toHaveLength(0);
  expect(snippetRow(renderer, 'Multi')).toBeDefined();
});

it('keeps padding off the scroll container in the pending command preview', () => {
  state.snippets = [{ id: 'global', hostId: null, label: 'Multi', command: 'echo one\necho two' }];
  const renderer = mount(true);

  press(snippetRow(renderer, 'Multi'));

  const scroll = renderer.root.findByType('ScrollView');
  const className: unknown = scroll.props.className;
  if (typeof className !== 'string') {
    throw new Error('preview scroll view has no className');
  }
  const tokens = className.split(/\s+/);
  expect(tokens.some(token => /^(?:p|px|py|pt|pb|ps|pe|pl|pr)-/.test(token))).toBe(false);
  expect(tokens).toContain('max-h-102');

  const wrapper = renderer.root.findAllByType('View').find(node => node.children.includes(scroll));
  if (wrapper === undefined) {
    throw new Error('preview scroll view is not wrapped in a View');
  }
  const wrapperClassName: unknown = wrapper.props.className;
  if (typeof wrapperClassName !== 'string') {
    throw new Error('preview wrapper has no className');
  }
  expect(wrapperClassName.split(/\s+/)).toEqual(
    expect.arrayContaining(['rounded-md', 'bg-muted', 'p-2'])
  );
});

it('sends a plain single-line snippet immediately', () => {
  const onSelect = vi.fn<(snippet: unknown) => void>();
  const renderer = mount(true, onSelect);

  press(snippetRow(renderer, 'Global'));

  expect(onSelect).toHaveBeenCalledTimes(1);
  expect(onSelect).toHaveBeenCalledWith(state.snippets[0]);
  expect(renderer.root.findAllByType('Button')).toHaveLength(0);
});
