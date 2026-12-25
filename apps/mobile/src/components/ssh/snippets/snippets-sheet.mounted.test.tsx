import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type SshSnippet } from '@/lib/ssh/snippets';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SnippetsSheet } from './snippets-sheet';

const state = vi.hoisted(() => ({
  useSshSnippets: vi.fn(),
  onSelect: vi.fn(),
  onManage: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: object) => (options ? `${key} ${JSON.stringify(options)}` : key),
  }),
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('@/components/ui/sheet', () => ({
  Sheet: ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
    visible ? createElement('Sheet', null, children) : null,
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({ Settings2: 'Settings2' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ ROW_TARGET_CLASS: '', STATE_ACTION_CLASS: '' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000' }),
}));
vi.mock('@/lib/ssh/use-ssh', () => ({ useSshSnippets: state.useSshSnippets }));

function snippet(overrides: Partial<SshSnippet>): SshSnippet {
  return {
    id: 'snippet',
    label: 'snippet',
    command: 'echo hi',
    appendNewline: true,
    hostId: null,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

let mounted: ReactTestRenderer | undefined = undefined;

function tree(visible: boolean) {
  return createElement(SnippetsSheet, {
    visible,
    hostId: 'host-1',
    onSelect: (selection: SshSnippet) => {
      state.onSelect(selection);
    },
    onManage: () => {
      state.onManage();
    },
    onClose: vi.fn<() => void>(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.useSshSnippets.mockReturnValue({
    data: [
      snippet({ id: 'global', label: 'Global snippet' }),
      snippet({ id: 'host', label: 'Host snippet', hostId: 'host-1' }),
      snippet({ id: 'other', label: 'Other snippet', hostId: 'host-2' }),
    ],
    isPending: false,
    isError: false,
  });
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
});

describe('SnippetsSheet', () => {
  it('does not load or filter snippets while hidden', () => {
    act(() => {
      mounted = TestRenderer.create(tree(false));
    });
    expect(state.useSshSnippets).not.toHaveBeenCalled();

    act(() => {
      mounted?.update(tree(true));
    });
    expect(state.useSshSnippets).toHaveBeenCalledTimes(1);
  });

  it('renders matching snippets and the manage action once opened', () => {
    act(() => {
      mounted = TestRenderer.create(tree(true));
    });
    if (mounted === undefined) {
      throw new Error('SnippetsSheet did not mount');
    }
    const labels = mounted.root
      .findAllByType('Pressable')
      .map(node => node.props.accessibilityLabel);
    expect(labels).toContain('ssh.snippets.send {"label":"Global snippet"}');
    expect(labels).toContain('ssh.snippets.send {"label":"Host snippet"}');
    expect(labels).not.toContain('ssh.snippets.send {"label":"Other snippet"}');
    expect(labels).toContain('ssh.snippets.manage');

    const rows = mounted.root.findAllByType('Pressable');
    const globalRow = rows.find(
      row => row.props.accessibilityLabel === 'ssh.snippets.send {"label":"Global snippet"}'
    );
    act(() => {
      (globalRow?.props.onPress as (() => void) | undefined)?.();
    });
    expect(state.onSelect).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'global', label: 'Global snippet' })
    );

    const manageRow = rows.find(row => row.props.accessibilityLabel === 'ssh.snippets.manage');
    act(() => {
      (manageRow?.props.onPress as (() => void) | undefined)?.();
    });
    expect(state.onManage).toHaveBeenCalledTimes(1);
  });

  it('shows the empty state when no snippets match the host', () => {
    state.useSshSnippets.mockReturnValue({
      data: [snippet({ id: 'other', hostId: 'host-2' })],
      isPending: false,
      isError: false,
    });
    act(() => {
      mounted = TestRenderer.create(tree(true));
    });
    const manage = mounted?.root.findByType('Button');
    act(() => {
      (manage?.props.onPress as (() => void) | undefined)?.();
    });
    expect(state.onManage).toHaveBeenCalledTimes(1);
  });
});
