import { createElement, Fragment } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { confirmAppActionStart } from '@/lib/app-actions/confirm-app-action-start';
import {
  getAppActionStartConfirmRequest,
  requestAppActionStartConfirm,
  setAppActionStartConfirmHostMounted,
  settleAllAppActionStartConfirms,
  useAppActionStartConfirmRequest,
} from '@/lib/app-actions/start-confirm';
import { setAppLockStatus } from '@/lib/app-lock-state';
import { act, type TestRenderer } from '@/test/renderer';
import {
  renderWithProviders,
  type RenderWithProvidersResult,
  waitFor,
} from '@/test/render-with-providers';

import { PortalHost } from '@rn-primitives/portal';
import { AppActionStartConfirmHost } from './app-action-start-confirm-host';

vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: () => undefined }),
  },
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  StatusBar: { currentHeight: 0 },
  Text: 'Text',
  View: 'View',
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1, scale: 2 }),
}));
vi.mock('@rn-primitives/slot', () => ({ Text: 'Slot.Text' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    destructiveForeground: '#FFFFFF',
    foreground: '#1A1A10',
    primary: '#00BAA9',
    primaryForeground: '#FFFFFF',
  }),
}));

let mounted: RenderWithProvidersResult | undefined = undefined;

function StoreSnapshotProbe({ snapshots }: { snapshots: (boolean | undefined)[] }) {
  const request = useAppActionStartConfirmRequest();
  snapshots.push(request === undefined ? undefined : request.dismissed);
  return null;
}

async function mountHost(snapshots?: (boolean | undefined)[]): Promise<RenderWithProvidersResult> {
  mounted = await renderWithProviders(
    createElement(
      Fragment,
      null,
      createElement(AppActionStartConfirmHost, null),
      snapshots === undefined ? null : createElement(StoreSnapshotProbe, { snapshots }),
      createElement(PortalHost, null)
    )
  );
  return mounted;
}

function isType(node: TestRenderer.ReactTestInstance, type: string): boolean {
  return typeof node.type === 'string' && node.type === type;
}

function textNodes(renderer: TestRenderer.ReactTestRenderer, text: string) {
  return renderer.root.findAll(
    node =>
      isType(node, 'Text') &&
      node.children.some(child => typeof child === 'string' && child.includes(text))
  );
}

function pressableWith(renderer: TestRenderer.ReactTestRenderer, token: string) {
  return renderer.root.find(
    node =>
      isType(node, 'Pressable') &&
      typeof node.props.className === 'string' &&
      node.props.className.includes(token)
  );
}

function bottomSheet(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.find(node => isType(node, 'BottomSheet'));
}

beforeEach(() => {
  setAppLockStatus('unlocked');
  settleAllAppActionStartConfirms(false);
  setAppActionStartConfirmHostMounted(false);
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  setAppLockStatus('preference-loading');
  settleAllAppActionStartConfirms(false);
  setAppActionStartConfirmHostMounted(false);
});

describe('AppActionStartConfirmHost lifecycle', () => {
  it('refuses a confirmation after the host unmounts', async () => {
    const view = await mountHost();
    view.unmount();
    mounted = undefined;

    const answer = Promise.withResolvers<boolean>();
    expect(requestAppActionStartConfirm({ prompt: 'fix the build' }, answer.resolve)).toBeNull();
    await expect(confirmAppActionStart({ prompt: 'fix the build' })).resolves.toBe(false);
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
  });

  it('notifies subscribers when a relock dismisses the pending confirmation', async () => {
    const snapshots: (boolean | undefined)[] = [];
    const view = await mountHost(snapshots);
    const answer = Promise.withResolvers<boolean>();
    act(() => {
      requestAppActionStartConfirm({ prompt: 'fix the build' }, answer.resolve);
    });

    await waitFor(() => textNodes(view.renderer, 'fix the build').length === 1);
    expect(snapshots.at(-1)).toBe(false);

    await act(async () => {
      setAppLockStatus('locked');
      await Promise.resolve();
    });

    await expect(answer.promise).resolves.toBe(false);
    await waitFor(() => snapshots.at(-1) === true);
    expect(snapshots.at(-1)).toBe(true);
  });

  it('shows the next queued confirmation after the first is confirmed', async () => {
    const view = await mountHost();
    const first = Promise.withResolvers<boolean>();
    const second = Promise.withResolvers<boolean>();
    act(() => {
      requestAppActionStartConfirm({ prompt: 'first request' }, first.resolve);
      requestAppActionStartConfirm({ prompt: 'second request' }, second.resolve);
    });

    await waitFor(() => textNodes(view.renderer, 'first request').length === 1);
    act(() => {
      const onPress = pressableWith(view.renderer, 'bg-primary').props.onPress as
        | (() => void)
        | undefined;
      onPress?.();
      (bottomSheet(view.renderer).props.onDismiss as (() => void) | undefined)?.();
    });
    await expect(first.promise).resolves.toBe(true);

    await waitFor(() => textNodes(view.renderer, 'second request').length === 1);
    expect(bottomSheet(view.renderer).props.index).toBe(0);

    act(() => {
      const onPress = pressableWith(view.renderer, 'border-input').props.onPress as
        | (() => void)
        | undefined;
      onPress?.();
      (bottomSheet(view.renderer).props.onDismiss as (() => void) | undefined)?.();
    });
    await expect(second.promise).resolves.toBe(false);
    expect(view.renderer.toJSON()).toBeNull();
  });
});
