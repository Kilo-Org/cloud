import { createElement, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, TestRenderer } from '@/test/renderer';

import { BuildLogSection, BuildStatusPending } from './environment-build-detail-parts';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({ height: 800, width: 400 }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  // The shared `cn` helper reaches `@/i18n`, which installs this plugin at
  // module load.
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666666' }),
}));

function render(element: ReactElement) {
  const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    holder.current = TestRenderer.create(element);
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

describe('environment build detail async error accessibility', () => {
  it('announces a failed build status with a retry action', () => {
    const renderer = render(
      createElement(BuildStatusPending, { failed: true, onRetry: () => undefined })
    );

    const alerts = renderer.root.findAll(node => node.props.accessibilityRole === 'alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.props.accessibilityLiveRegion).toBe('polite');
    expect(alerts[0]?.props.children).toBe('agentChat.environment.couldNotLoadBuild');
    expect(renderer.root.findAllByType('Button')).toHaveLength(1);
  });

  it('announces a failed build log with a retry action', () => {
    const renderer = render(
      createElement(BuildLogSection, {
        open: true,
        onToggle: () => undefined,
        lines: [],
        truncated: false,
        isLoading: false,
        isError: true,
        onRetry: () => undefined,
      })
    );

    const alerts = renderer.root.findAll(node => node.props.accessibilityRole === 'alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.props.accessibilityLiveRegion).toBe('polite');
    expect(alerts[0]?.props.children).toBe('agentChat.environment.couldNotLoadBuildLogs');
    expect(renderer.root.findAllByType('Button')).toHaveLength(1);
  });
});
