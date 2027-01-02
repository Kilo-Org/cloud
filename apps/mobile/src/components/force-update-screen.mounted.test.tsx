import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { ForceUpdateScreen } from './force-update-screen';

const STORE_ERROR = 'Could not open the app store.';

const COPY: Readonly<Record<string, string>> = {
  'forceUpdate.title': 'Update required',
  'forceUpdate.description': 'Please update the app to continue.',
  'forceUpdate.updateNow': 'Update now',
  'forceUpdate.couldNotOpenStore': STORE_ERROR,
  'forceUpdate.appStorePage': 'App Store page',
  'common.tryAgain': 'Try Again',
  'common.openInBrowser': 'Open in Browser',
};

const storeMock = vi.hoisted(() => ({
  openURL: vi.fn<(url: string) => Promise<void>>(),
}));

const accessibilityMock = vi.hoisted(() => ({
  announceForAccessibility: vi.fn(),
  setAccessibilityFocus: vi.fn(),
}));

// Mutated between tests so one suite can prove both platform channels.
const platformMock = vi.hoisted(() => ({ OS: 'android' as 'android' | 'ios' }));

vi.mock('react-native', () => ({
  AccessibilityInfo: accessibilityMock,
  Linking: { openURL: storeMock.openURL },
  Platform: platformMock,
  View: 'View',
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => COPY[key] ?? key,
  }),
}));
vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => COPY[key] ?? key },
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/ui/icons', () => ({ Download: 'Download' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000' }),
}));
vi.mock('@/lib/store-links', () => ({
  storeUrlForPlatform: () => 'https://example.com/store',
}));

type Renderer = TestRenderer.ReactTestRenderer;

async function mount(): Promise<Renderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(createElement(ForceUpdateScreen));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function textNodes(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text');
}

function errorTexts(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return textNodes(root).filter(node => node.props.children === STORE_ERROR);
}

function buttonWithLabel(
  root: TestRenderer.ReactTestInstance,
  label: string
): TestRenderer.ReactTestInstance | undefined {
  return root
    .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Button')
    .find(button => textNodes(button).some(node => node.props.children === label));
}

async function press(root: TestRenderer.ReactTestInstance, label: string): Promise<void> {
  const button = buttonWithLabel(root, label);
  if (!button) {
    throw new Error(`missing ${label} button`);
  }
  const onPress = button.props.onPress as () => void;
  await act(async () => {
    onPress();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('ForceUpdateScreen store-open error announcement', () => {
  beforeEach(() => {
    storeMock.openURL.mockReset();
    accessibilityMock.announceForAccessibility.mockClear();
  });

  it('Android: exposes the failure as a polite live region and clears it on success', async () => {
    platformMock.OS = 'android';
    storeMock.openURL
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(undefined);

    const renderer = await mount();
    expect(errorTexts(renderer.root)).toHaveLength(0);
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();

    await press(renderer.root, COPY['forceUpdate.updateNow'] ?? '');

    const errors = errorTexts(renderer.root);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.props.accessibilityLiveRegion).toBe('polite');
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();

    // The retry and browser actions remain available beside the error.
    expect(buttonWithLabel(renderer.root, COPY['common.tryAgain'] ?? '')).toBeDefined();
    expect(buttonWithLabel(renderer.root, COPY['common.openInBrowser'] ?? '')).toBeDefined();

    await press(renderer.root, COPY['common.tryAgain'] ?? '');

    expect(errorTexts(renderer.root)).toHaveLength(0);
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('iOS: announces the failure once after mount and stays silent on success', async () => {
    platformMock.OS = 'ios';
    storeMock.openURL
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(undefined);

    const renderer = await mount();
    expect(errorTexts(renderer.root)).toHaveLength(0);
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();

    await press(renderer.root, COPY['forceUpdate.updateNow'] ?? '');

    const errors = errorTexts(renderer.root);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.props.accessibilityLiveRegion).toBeUndefined();
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledWith(STORE_ERROR);

    await press(renderer.root, COPY['common.tryAgain'] ?? '');

    expect(errorTexts(renderer.root)).toHaveLength(0);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });
});
