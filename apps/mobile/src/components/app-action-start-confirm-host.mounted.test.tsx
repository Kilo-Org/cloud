import { createElement, Fragment } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { confirmAppActionStart } from '@/lib/app-actions/confirm-app-action-start';
import {
  getAppActionStartConfirmRequest,
  requestAppActionStartConfirm,
  setAppActionStartConfirmHostMounted,
  settleAllAppActionStartConfirms,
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

function AppActionStartConfirmHarness() {
  return createElement(
    Fragment,
    null,
    createElement(AppActionStartConfirmHost, null),
    createElement(PortalHost, null)
  );
}

async function mountHost(): Promise<RenderWithProvidersResult> {
  mounted = await renderWithProviders(createElement(AppActionStartConfirmHarness, null));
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

describe('AppActionStartConfirmHost', () => {
  it('renders nothing while no request is pending', async () => {
    const view = await mountHost();
    expect(view.renderer.toJSON()).toBeNull();
    expect(view.renderer.root.findAll(node => isType(node, 'BottomSheet'))).toHaveLength(0);
  });

  it('resolves true when the person continues', async () => {
    const view = await mountHost();
    const answer = Promise.withResolvers<boolean>();
    act(() => {
      requestAppActionStartConfirm(
        { prompt: 'fix the build', repository: 'owner/repo', sessionId: 'ses_original' },
        answer.resolve
      );
    });

    await waitFor(() => textNodes(view.renderer, 'fix the build').length === 1);
    expect(textNodes(view.renderer, 'owner/repo')).toHaveLength(1);
    expect(textNodes(view.renderer, 'ses_original')).toHaveLength(1);

    act(() => {
      const onPress = pressableWith(view.renderer, 'bg-primary').props.onPress as
        | (() => void)
        | undefined;
      onPress?.();
    });
    act(() => {
      (bottomSheet(view.renderer).props.onDismiss as (() => void) | undefined)?.();
    });

    await expect(answer.promise).resolves.toBe(true);
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
  });

  it('resolves false and clears the request when the person cancels', async () => {
    const view = await mountHost();
    const answer = Promise.withResolvers<boolean>();
    act(() => {
      requestAppActionStartConfirm({ prompt: 'fix the build' }, answer.resolve);
    });

    await waitFor(() => textNodes(view.renderer, 'fix the build').length === 1);
    act(() => {
      const onPress = pressableWith(view.renderer, 'border-input').props.onPress as
        | (() => void)
        | undefined;
      onPress?.();
    });
    act(() => {
      (bottomSheet(view.renderer).props.onDismiss as (() => void) | undefined)?.();
    });

    await expect(answer.promise).resolves.toBe(false);
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
    expect(view.renderer.toJSON()).toBeNull();
  });

  it('dismisses the confirmation and answers false when the app relocks', async () => {
    const view = await mountHost();
    const answer = Promise.withResolvers<boolean>();
    act(() => {
      requestAppActionStartConfirm(
        { prompt: 'fix the build', repository: 'owner/repo', sessionId: 'ses_original' },
        answer.resolve
      );
    });

    await waitFor(() => textNodes(view.renderer, 'fix the build').length === 1);
    expect(bottomSheet(view.renderer).props.index).toBe(0);

    await act(async () => {
      setAppLockStatus('locked');
      await Promise.resolve();
    });

    await waitFor(() => bottomSheet(view.renderer).props.index === -1);
    await expect(answer.promise).resolves.toBe(false);
    expect(getAppActionStartConfirmRequest()).toMatchObject({ dismissed: true });

    act(() => {
      (bottomSheet(view.renderer).props.onDismiss as (() => void) | undefined)?.();
    });
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
    expect(view.renderer.toJSON()).toBeNull();
  });

  it('dismisses a confirmation that arrives while the app is locked', async () => {
    const view = await mountHost();
    await act(async () => {
      setAppLockStatus('locked');
      await Promise.resolve();
    });
    const answer = Promise.withResolvers<boolean>();
    act(() => {
      requestAppActionStartConfirm({ prompt: 'fix the build' }, answer.resolve);
    });

    await waitFor(() => bottomSheet(view.renderer).props.index === -1);
    act(() => {
      (bottomSheet(view.renderer).props.onDismiss as (() => void) | undefined)?.();
    });
    await expect(answer.promise).resolves.toBe(false);
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
    expect(view.renderer.toJSON()).toBeNull();
  });

  it('answers false when Continue is pressed after the app locks before the effect dismisses', async () => {
    const view = await mountHost();
    const answer = Promise.withResolvers<boolean>();
    act(() => {
      requestAppActionStartConfirm({ prompt: 'fix the build' }, answer.resolve);
    });

    await waitFor(() => textNodes(view.renderer, 'fix the build').length === 1);
    act(() => {
      setAppLockStatus('locked');
      const onPress = pressableWith(view.renderer, 'bg-primary').props.onPress as
        | (() => void)
        | undefined;
      onPress?.();
      (bottomSheet(view.renderer).props.onDismiss as (() => void) | undefined)?.();
    });

    await expect(answer.promise).resolves.toBe(false);
    await waitFor(() => getAppActionStartConfirmRequest() === undefined);
    expect(view.renderer.toJSON()).toBeNull();
  });

  it('settles every queued confirmation false when the app relocks', async () => {
    const view = await mountHost();
    const first = Promise.withResolvers<boolean>();
    const second = Promise.withResolvers<boolean>();
    act(() => {
      requestAppActionStartConfirm({ prompt: 'first request' }, first.resolve);
      requestAppActionStartConfirm({ prompt: 'second request' }, second.resolve);
    });

    await waitFor(() => textNodes(view.renderer, 'first request').length === 1);
    await act(async () => {
      setAppLockStatus('locked');
      await Promise.resolve();
    });

    await expect(first.promise).resolves.toBe(false);
    await expect(second.promise).resolves.toBe(false);
    expect(getAppActionStartConfirmRequest()).toMatchObject({ dismissed: true });

    act(() => {
      (bottomSheet(view.renderer).props.onDismiss as (() => void) | undefined)?.();
    });
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
    expect(view.renderer.toJSON()).toBeNull();
  });

  it('dismisses a confirmation that arrives while the privacy lock is still loading', async () => {
    const view = await mountHost();
    await act(async () => {
      setAppLockStatus('preference-loading');
      await Promise.resolve();
    });
    const answer = Promise.withResolvers<boolean>();
    act(() => {
      requestAppActionStartConfirm({ prompt: 'fix the build' }, answer.resolve);
    });

    await waitFor(() => bottomSheet(view.renderer).props.index === -1);
    act(() => {
      (bottomSheet(view.renderer).props.onDismiss as (() => void) | undefined)?.();
    });
    await expect(answer.promise).resolves.toBe(false);
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
    expect(view.renderer.toJSON()).toBeNull();
  });

  it('answers false when Continue is pressed while the privacy lock is still loading', async () => {
    const view = await mountHost();
    const answer = Promise.withResolvers<boolean>();
    act(() => {
      requestAppActionStartConfirm({ prompt: 'fix the build' }, answer.resolve);
    });

    await waitFor(() => textNodes(view.renderer, 'fix the build').length === 1);
    act(() => {
      setAppLockStatus('preference-loading');
      const onPress = pressableWith(view.renderer, 'bg-primary').props.onPress as
        | (() => void)
        | undefined;
      onPress?.();
      (bottomSheet(view.renderer).props.onDismiss as (() => void) | undefined)?.();
    });

    await expect(answer.promise).resolves.toBe(false);
    await waitFor(() => getAppActionStartConfirmRequest() === undefined);
    expect(view.renderer.toJSON()).toBeNull();
  });

  it('settles false without showing a confirmation when the app locks before the gate continuation runs', async () => {
    const view = await mountHost();
    let pending: Promise<boolean> = Promise.resolve(true);
    act(() => {
      pending = confirmAppActionStart({ prompt: 'fix the build' });
      setAppLockStatus('locked');
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
    expect(view.renderer.toJSON()).toBeNull();
    await expect(pending).resolves.toBe(false);
  });

  it('settles a pending request false when the host unmounts', async () => {
    const view = await mountHost();
    const answer = Promise.withResolvers<boolean>();
    act(() => {
      requestAppActionStartConfirm({ prompt: 'fix the build' }, answer.resolve);
    });

    await waitFor(() => getAppActionStartConfirmRequest() !== undefined);
    view.unmount();
    mounted = undefined;

    await expect(answer.promise).resolves.toBe(false);
    expect(getAppActionStartConfirmRequest()).toBeUndefined();
  });
});
