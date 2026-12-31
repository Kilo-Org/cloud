import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { HostForwardsSection } from './host-forwards-section';

const state = vi.hoisted(() => ({
  useSshForwards: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View' }));
vi.mock('@/components/ssh/forwards/forward-editor-sheet', () => ({
  ForwardEditorSheet: 'ForwardEditorSheet',
}));
// The real status component reaches `announceForA11y` (an iOS-only imperative
// bridge) and `Platform.OS`, neither of which this Node renderer provides; the
// stub keeps its message and styling inspectable.
vi.mock('@/components/ui/accessible-status', async () => {
  const { createElement: createHostElement } = await import('react');
  return {
    AccessibleStatus: ({
      message,
      tone,
      className,
    }: {
      message: string | null;
      tone?: string;
      className?: string;
    }) =>
      message == null
        ? null
        : createHostElement('AccessibleStatus', { message, tone: tone ?? 'error', className }),
  };
});
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ Plug: 'Plug', Plus: 'Plus' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000', mutedForeground: '#000000' }),
}));
vi.mock('@/lib/ssh/forwards', () => ({
  forwardLabel: () => 'forward',
}));
vi.mock('@/lib/ssh/use-forwards', () => ({
  useSshForwards: state.useSshForwards,
}));

let mounted: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  state.useSshForwards.mockReset();
});

function hostByType(root: ReactTestInstance, type: string): ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && node.type === type);
}

describe('HostForwardsSection', () => {
  it('announces the load failure through AccessibleStatus instead of plain Text', () => {
    state.useSshForwards.mockReturnValue({
      isPending: false,
      isError: true,
      data: undefined,
    });

    act(() => {
      mounted = TestRenderer.create(
        createElement(HostForwardsSection, { hostId: 'host-1', disabled: false })
      );
    });
    if (mounted === null) {
      throw new Error('Section did not mount');
    }

    const statuses = hostByType(mounted.root, 'AccessibleStatus');
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.props.message).toBe('ssh.forwards.loadFailed');
    expect(statuses[0]?.props.tone).toBe('error');
    expect(statuses[0]?.props.className).toBe('text-xs');

    const plainStatusTexts = hostByType(mounted.root, 'Text').filter(
      node => node.props.children === 'ssh.forwards.loadFailed'
    );
    expect(plainStatusTexts).toHaveLength(0);
  });
});
