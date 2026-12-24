import { PortalHost } from '@rn-primitives/portal';
import { createElement, Fragment } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  confirmAppActionStart,
  getAppActionConfirmRequest,
  settleAllAppActionConfirms,
} from '@/lib/app-actions/confirm-app-action-start';
import { setAppLockSnapshot } from '@/lib/app-lock-state';
import { act, type TestRenderer } from '@/test/renderer';
import {
  renderWithProviders,
  type RenderWithProvidersResult,
  waitFor,
} from '@/test/render-with-providers';

import { AppActionConfirmHost } from './app-action-confirm-host';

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
  useThemeColors: () => new Proxy({}, { get: () => '#000000' }),
}));

let mounted: RenderWithProvidersResult | undefined = undefined;

function AppActionConfirmHarness() {
  return createElement(
    Fragment,
    null,
    createElement(AppActionConfirmHost, null),
    createElement(PortalHost, null)
  );
}

async function mountHost(): Promise<RenderWithProvidersResult> {
  mounted = await renderWithProviders(createElement(AppActionConfirmHarness, null));
  return mounted;
}

function isType(node: TestRenderer.ReactTestInstance, type: string): boolean {
  return typeof node.type === 'string' && node.type === type;
}

function textNodesContaining(renderer: TestRenderer.ReactTestRenderer, token: string) {
  return renderer.root.findAll(
    node =>
      isType(node, 'Text') &&
      node.children.some(child => typeof child === 'string' && child.includes(token))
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

/** The sheet the dialog presents, for driving the mock's own props. */
function bottomSheet(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.find(node => isType(node, 'BottomSheet'));
}

beforeEach(() => {
  settleAllAppActionConfirms(false);
  setAppLockSnapshot({ status: 'unlocked', backgroundLockDeadline: null });
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  settleAllAppActionConfirms(false);
});

describe('AppActionConfirmHost', () => {
  it('renders nothing while no confirmation is pending', async () => {
    const view = await mountHost();

    expect(view.renderer.toJSON()).toBeNull();
    expect(view.renderer.root.findAll(node => isType(node, 'BottomSheet'))).toHaveLength(0);
  });

  it('draws the pending request and resolves Continue through the sheet report', async () => {
    const view = await mountHost();
    const answer = confirmAppActionStart({
      prompt: 'fix the build',
      repository: 'owner/repo',
      sessionId: 'ses_original',
    });

    await waitFor(() => textNodesContaining(view.renderer, 'fix the build').length === 1);
    expect(textNodesContaining(view.renderer, 'owner/repo').length).toBeGreaterThan(0);
    expect(textNodesContaining(view.renderer, 'ses_original').length).toBeGreaterThan(0);
    expect(textNodesContaining(view.renderer, 'Start this agent?').length).toBe(1);

    act(() => {
      const onPress = pressableWith(view.renderer, 'bg-destructive').props.onPress as
        | (() => void)
        | undefined;
      onPress?.();
    });
    act(() => {
      const report = bottomSheet(view.renderer).props.onDismiss as (() => void) | undefined;
      report?.();
    });

    await expect(answer).resolves.toBe(true);
    expect(getAppActionConfirmRequest()).toBeUndefined();
  });

  it('clears the request copy and dismisses the sheet when the app lock closes', async () => {
    const view = await mountHost();
    const answer = confirmAppActionStart({
      prompt: 'fix the build',
      repository: 'owner/repo',
      sessionId: 'ses_original',
    });

    await waitFor(() => textNodesContaining(view.renderer, 'fix the build').length === 1);

    act(() => {
      setAppLockSnapshot({ status: 'locked', unlockOutcome: null });
    });

    await expect(answer).resolves.toBe(false);
    await waitFor(
      () =>
        textNodesContaining(view.renderer, 'fix the build').length === 0 &&
        textNodesContaining(view.renderer, 'owner/repo').length === 0 &&
        textNodesContaining(view.renderer, 'ses_original').length === 0 &&
        bottomSheet(view.renderer).props.index === -1
    );

    act(() => {
      const report = bottomSheet(view.renderer).props.onDismiss as (() => void) | undefined;
      report?.();
    });

    await waitFor(() => getAppActionConfirmRequest() === undefined);
    expect(view.renderer.toJSON()).toBeNull();
  });

  it('settles a pending request false when the host unmounts', async () => {
    const view = await mountHost();
    const answer = confirmAppActionStart({ prompt: 'fix the build' });

    await waitFor(() => getAppActionConfirmRequest() !== undefined);
    view.unmount();
    mounted = undefined;

    await expect(answer).resolves.toBe(false);
    expect(getAppActionConfirmRequest()).toBeUndefined();
  });
});
