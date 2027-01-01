import { type ComponentProps, createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AnalysisCapacityNotice } from './analysis-capacity-notice';

type State = ComponentProps<typeof AnalysisCapacityNotice>['state'];

const accessibilityMock = vi.hoisted(() => ({
  announceForAccessibility: vi.fn(),
}));

// Mutated between tests so one suite can prove both platform channels.
const platformMock = vi.hoisted(() => ({ OS: 'android' as 'android' | 'ios' }));

vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  Platform: platformMock,
  I18nManager: { isRTL: false },
  AccessibilityInfo: accessibilityMock,
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/utils', () => ({
  cn: (...values: unknown[]) => values.filter(Boolean).join(' '),
}));

type Renderer = TestRenderer.ReactTestRenderer;

async function mount(state: State, onRetry: () => void = vi.fn()): Promise<Renderer> {
  const ref: { current: Renderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(createElement(AnalysisCapacityNotice, { state, onRetry }));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

async function update(
  renderer: Renderer,
  state: State,
  onRetry: () => void = vi.fn()
): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    renderer.update(createElement(AnalysisCapacityNotice, { state, onRetry }));
  });
}

function textNodes(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text');
}

describe('AnalysisCapacityNotice accessibility', () => {
  beforeEach(() => {
    accessibilityMock.announceForAccessibility.mockClear();
  });

  it('Android: full renders a polite live region without an imperative announce', async () => {
    platformMock.OS = 'android';
    const renderer = await mount('full');

    const texts = textNodes(renderer.root);
    expect(texts).toHaveLength(1);
    expect(texts[0]?.props.accessibilityLiveRegion).toBe('polite');
    expect(texts[0]?.props.children).toBe('securityAgent.analysis.capacityFull');
    expect(texts[0]?.props.className).toContain('text-xs');
    expect(texts[0]?.props.className).toContain('text-muted-foreground');
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('Android: error renders a polite live region without an imperative announce', async () => {
    platformMock.OS = 'android';
    const renderer = await mount('error');

    const texts = textNodes(renderer.root);
    expect(texts).toHaveLength(2);
    expect(texts[0]?.props.accessibilityLiveRegion).toBe('polite');
    expect(texts[0]?.props.children).toBe('securityAgent.analysis.couldNotCheckCapacity');
    expect(texts[0]?.props.className).toContain('text-xs');
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('iOS: full announces once without a live region and a repeat stays silent', async () => {
    platformMock.OS = 'ios';
    const renderer = await mount('full');

    const texts = textNodes(renderer.root);
    expect(texts).toHaveLength(1);
    expect(texts[0]?.props.accessibilityLiveRegion).toBeUndefined();
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledWith(
      'securityAgent.analysis.capacityFull'
    );

    await update(renderer, 'full');
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('iOS: error announces once without a live region and a repeat stays silent', async () => {
    platformMock.OS = 'ios';
    const renderer = await mount('error');

    const texts = textNodes(renderer.root);
    expect(texts.filter(node => node.props.accessibilityLiveRegion !== undefined)).toHaveLength(0);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledWith(
      'securityAgent.analysis.couldNotCheckCapacity'
    );

    await update(renderer, 'error');
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('renders nothing for the available and loading states', async () => {
    platformMock.OS = 'ios';
    const available = await mount('available');
    const loading = await mount('loading');
    expect(available.toJSON()).toBeNull();
    expect(loading.toJSON()).toBeNull();
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();
    available.unmount();
    loading.unmount();
  });

  it('error keeps the Retry button semantics, tap target, and handler', async () => {
    platformMock.OS = 'android';
    const onRetry = vi.fn<() => void>();
    const renderer = await mount('error', onRetry);

    const button = renderer.root.findByType('Pressable');
    expect(button.props.accessibilityRole).toBe('button');
    expect(button.props.accessibilityLabel).toBe('common.retry');
    expect(button.props.className).toContain('min-h-[48px]');

    const onPress = button.props.onPress as () => void;
    await act(() => {
      onPress();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });
});
