import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { buildActiveProfileIndicatorState } from './active-profile-indicator-model';
import { ActiveProfileIndicator } from './active-profile-indicator';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/ui/icons', () => ({
  SlidersHorizontal: 'SlidersHorizontal',
  Check: 'Check',
  Settings2: 'Settings2',
}));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ warn: '#956011', mutedForeground: '#6f6a61', foreground: '#14130f' }),
}));

function mount(
  state: Parameters<typeof ActiveProfileIndicator>[0]['state'],
  onPress = vi.fn<() => void>()
) {
  const ref: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  act(() => {
    ref.current = TestRenderer.create(createElement(ActiveProfileIndicator, { state, onPress }));
  });
  const renderer = ref.current;
  if (renderer === null) {
    throw new Error('the indicator did not render');
  }
  return { renderer, onPress };
}

function pill(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findByType('Pressable' as never);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('ActiveProfileIndicator', () => {
  it('renders nothing when there is no state', () => {
    const { renderer } = mount(null);
    expect(renderer.toJSON()).toBeNull();
  });

  it('renders the label and names every layer in the accessibility label', () => {
    const state = buildActiveProfileIndicatorState({
      selectedProfileName: 'Backend',
      repoBoundProfileName: 'Repo profile',
      hasSelectedProfileId: true,
      hasManualEnvVars: false,
      hasManualSetupCommands: false,
    });
    const { renderer } = mount(state);

    const node = pill(renderer);
    expect(node.props.accessibilityRole).toBe('button');
    const label = node.props.accessibilityLabel as string;
    expect(label).toContain('Profiles active');
    expect(label).toContain('Repo profile: Repo profile');
    expect(label).toContain('Selected profile: Backend');
    expect(label).toContain('Open Settings to review');
    expect(renderer.root.findByType('SlidersHorizontal' as never)).toBeTruthy();
  });

  it('joins a Japanese label with the catalog’s own punctuation', async () => {
    await i18n.changeLanguage('ja');
    try {
      const state = buildActiveProfileIndicatorState({
        selectedProfileName: 'Backend',
        repoBoundProfileName: 'Repo profile',
        hasSelectedProfileId: true,
        hasManualEnvVars: true,
        hasManualSetupCommands: true,
      });
      const { renderer } = mount(state);

      const label = pill(renderer).props.accessibilityLabel as string;
      // The catalog's own sentence, colon and list marks, never the ASCII ones.
      expect(label).toContain('。');
      expect(label).toContain('：');
      expect(label).toContain('、');
      expect(label).not.toMatch(/[:.,] /);
      // The profile name is the user's own data, so it arrives unchanged.
      expect(label).toContain('Backend');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('renders the amber attention treatment for the needs-attention state', () => {
    const state = buildActiveProfileIndicatorState({
      selectedProfileName: null,
      repoBoundProfileName: null,
      hasSelectedProfileId: true,
      hasManualEnvVars: false,
      hasManualSetupCommands: false,
    });
    const { renderer } = mount(state);

    const node = pill(renderer);
    expect(node.props.accessibilityLabel).toContain('Config needs attention');
    const visual = node.findByType('View' as never);
    expect(visual.props.className).toContain('min-h-8');
    expect(visual.props.className).toContain('border-warn-tile-border');
    expect(visual.props.className).toContain('bg-warn-tile-bg');
  });

  it('carries the 44pt target on the pressable itself instead of clipped hitSlop', () => {
    const state = buildActiveProfileIndicatorState({
      selectedProfileName: 'Backend',
      repoBoundProfileName: null,
      hasSelectedProfileId: true,
      hasManualEnvVars: false,
      hasManualSetupCommands: false,
    });
    const { renderer } = mount(state);

    const node = pill(renderer);
    expect(String(node.props.className)).toContain(TOUCH_TARGET_CLASS);
    expect(node.props.hitSlop).toBeUndefined();
  });

  it('calls onPress when tapped', () => {
    const { renderer, onPress } = mount(
      buildActiveProfileIndicatorState({
        selectedProfileName: 'Backend',
        repoBoundProfileName: null,
        hasSelectedProfileId: true,
        hasManualEnvVars: false,
        hasManualSetupCommands: false,
      })
    );

    act(() => {
      (pill(renderer).props.onPress as () => void)();
    });
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});
