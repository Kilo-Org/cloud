import { createElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, TestRenderer } from '@/test/renderer';

import { BuildLogSection, BuildStatusPending } from './environment-build-detail-parts';

const platform = vi.hoisted(() => ({ OS: 'ios' as 'ios' | 'android' }));
const announceForA11y = vi.hoisted(() => vi.fn<(message: string) => void>());

vi.mock('react-native', () => ({
  Platform: platform,
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({ height: 800, width: 400 }),
}));
vi.mock('@/lib/a11y/announce', () => ({ announceForA11y }));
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

function logSection() {
  return createElement(BuildLogSection, {
    open: true,
    onToggle: () => undefined,
    lines: [],
    truncated: false,
    isLoading: false,
    isError: true,
    onRetry: () => undefined,
  });
}

describe('environment build detail async error accessibility', () => {
  beforeEach(() => {
    platform.OS = 'ios';
    announceForA11y.mockClear();
  });

  it('announces a failed build status on iOS with a retry action', () => {
    const renderer = render(
      createElement(BuildStatusPending, { failed: true, onRetry: () => undefined })
    );

    const messages = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Text' &&
        node.props.children === 'agentChat.environment.couldNotLoadBuild'
    );
    expect(messages).toHaveLength(1);
    expect(announceForA11y).toHaveBeenCalledWith('agentChat.environment.couldNotLoadBuild');
    expect(renderer.root.findAllByType('Button')).toHaveLength(1);
  });

  it('announces a failed build log on iOS with a retry action', () => {
    const renderer = render(logSection());

    const messages = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Text' &&
        node.props.children === 'agentChat.environment.couldNotLoadBuildLogs'
    );
    expect(messages).toHaveLength(1);
    expect(announceForA11y).toHaveBeenCalledWith('agentChat.environment.couldNotLoadBuildLogs');
    expect(renderer.root.findAllByType('Button')).toHaveLength(1);
  });

  it('exposes a polite live region for both errors on Android', () => {
    platform.OS = 'android';

    const status = render(
      createElement(BuildStatusPending, { failed: true, onRetry: () => undefined })
    );
    const logs = render(logSection());

    expect(
      status.root.findAll(node => node.props.accessibilityLiveRegion === 'polite')
    ).toHaveLength(1);
    expect(logs.root.findAll(node => node.props.accessibilityLiveRegion === 'polite')).toHaveLength(
      1
    );
    expect(announceForA11y).not.toHaveBeenCalled();
  });
});
