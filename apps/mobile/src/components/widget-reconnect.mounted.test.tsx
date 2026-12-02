import { createElement } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import { Button } from '@/components/ui/button';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { subscribeHomeWidgetRefreshRequest } from '@/lib/glanceable/home-widget-refresh-request';
import { act, TestRenderer } from '@/test/renderer';
import { WidgetReconnect } from './widget-reconnect';

const deps = vi.hoisted(() => ({
  alert: vi.fn(),
  supported: vi.fn<() => Promise<boolean>>(),
  widgetOwner: vi.fn<() => string | undefined>(),
  reauthorize: vi.fn<() => Promise<boolean>>(),
  capturePress: vi.fn<(onPress: () => void) => void>(),
}));
vi.mock('react-native', () => ({ Alert: { alert: deps.alert }, View: 'View' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/button', () => ({
  Button: ({ onPress }: { onPress: () => void }) => {
    deps.capturePress(onPress);
    return createElement('Button');
  },
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ reauthorizeWidget: deps.reauthorize }),
}));
vi.mock('@/lib/auth/uts-config', () => ({
  mobileUtsConfig: () => ({ environment: 'development' }),
}));
vi.mock('@/lib/auth/uts-widget-grant', () => ({ widgetGrantOwner: deps.widgetOwner }));
vi.mock('@/lib/auth/uts-widget-key', () => ({ widgetUtsSupported: deps.supported }));

beforeEach(() => {
  vi.resetAllMocks();
  deps.supported.mockResolvedValue(true);
});

async function mount(): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    ref.current = TestRenderer.create(createElement(WidgetReconnect, { userId: 'u1', epoch: 7 }));
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

it.each([
  { supported: false, key: undefined },
  { supported: true, key: 'test-native-key' },
])(
  'does not offer reauthorization without a supported software-grant upgrade (%j)',
  async setup => {
    deps.supported.mockResolvedValueOnce(setup.supported);
    deps.widgetOwner.mockReturnValueOnce(setup.key);
    const mounted = await mount();
    try {
      expect(mounted.root.findAllByType(Button)).toHaveLength(0);
    } finally {
      act(() => {
        mounted.unmount();
      });
    }
  }
);

it('shows a wrong-account warning, then hides the action and refreshes the widget after retry succeeds', async () => {
  deps.reauthorize
    .mockRejectedValueOnce(new MobileUtsError('account_mismatch'))
    .mockResolvedValueOnce(true);
  const refresh = vi.fn<() => void>();
  const unsubscribe = subscribeHomeWidgetRefreshRequest(refresh);
  const mounted = await mount();
  const press = async () => {
    const onPress = deps.capturePress.mock.lastCall?.[0];
    if (onPress === undefined) {
      throw new Error('reconnect action has no press handler');
    }
    await act(async () => {
      onPress();
      await Promise.resolve();
    });
  };
  try {
    await press();
    expect(deps.alert).toHaveBeenCalledWith(
      'login.reconnectThisAccount',
      'login.reconnectWrongAccount'
    );
    expect(refresh).not.toHaveBeenCalled();

    await press();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(mounted.root.findAllByType(Button)).toHaveLength(0);
  } finally {
    unsubscribe();
    act(() => {
      mounted.unmount();
    });
  }
});
