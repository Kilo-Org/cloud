import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';

import { CommitRow } from './commit-row';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/ui/icons', () => ({
  GitCommit: 'GitCommit',
}));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return {
    Text: 'Text',
    TextClassContext: React.createContext<string | undefined>(undefined),
  };
});
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#6f6a61' }),
}));

const COMMIT: SessionCommit = {
  repository: 'acme/widgets',
  commitHash: '0123456789abcdef0123456789abcdef01234567',
  commitMessage: 'Render inline session commits\n\nWith details',
  userMessageId: 'user-1',
  messageId: 'assistant-1',
  committedAt: '2026-12-18T10:02:00.000Z',
  pushStatus: 'pushed',
};

function mount(commit: SessionCommit, onPress = vi.fn<(commit: SessionCommit) => void>()) {
  const ref: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  act(() => {
    ref.current = TestRenderer.create(createElement(CommitRow, { commit, onPress }));
  });
  const renderer = ref.current;
  if (renderer === null) {
    throw new Error('the commit row did not render');
  }
  return { renderer, onPress };
}

function textChildren(renderer: TestRenderer.ReactTestRenderer): unknown[] {
  return renderer.root.findAllByType('Text' as never).map(node => node.props.children);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('CommitRow', () => {
  it('renders repository, short hash, subject, icon, and the 44dp touch floor', () => {
    const { renderer } = mount(COMMIT);
    const pressable = renderer.root.findByType('Pressable' as never);

    expect(String(pressable.props.className)).toContain(TOUCH_TARGET_CLASS);
    expect(pressable.props.accessibilityRole).toBe('button');
    expect(pressable.props.accessibilityLabel).toBe('Commit 0123456 details');
    expect(renderer.root.findByType('GitCommit' as never)).toBeTruthy();
    const texts = textChildren(renderer);
    expect(texts).toContain('acme/widgets');
    expect(texts).toContain('0123456');
    expect(texts).toContain('Render inline session commits');
  });

  it('omits the repository segment when absent', () => {
    const { renderer } = mount({ ...COMMIT, repository: undefined, commitMessage: 'No repo' });
    const texts = textChildren(renderer);
    expect(texts).not.toContain('acme/widgets');
    expect(texts).toContain('No repo');
  });

  it('falls back to the empty commit subject copy', () => {
    const { renderer } = mount({ ...COMMIT, commitMessage: '' });
    expect(textChildren(renderer)).toContain('Empty commit subject');
  });

  it('calls onPress with the commit when tapped', () => {
    const { renderer, onPress } = mount(COMMIT);
    const pressable = renderer.root.findByType('Pressable' as never);
    act(() => {
      (pressable.props.onPress as () => void)();
    });
    expect(onPress).toHaveBeenCalledWith(COMMIT);
  });
});
