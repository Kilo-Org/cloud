/* eslint-disable max-lines -- the lock-status presentation, dismissal and callback contract stays one suite (same pattern as sheet.mounted.test.tsx) */
// The native bottom-sheet window renders above the app's React tree, so the
// Biometric App Lock screen does not cover it. This suite pins the wrapper's
// answer: while the app is loading its unlock preference or locked, the sheet
// never presents, hides any open sheet's children without unmounting them,
// ignores self-dismissals (Android Back and the iOS backdrop tap), dismisses
// without telling the caller its sheet closed, and re-presents only when the
// caller still wants it open after unlocking.

import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Sheet } from '@/components/ui/sheet';
import { AppUnlockProvider } from '@/lib/app-unlock-context';
import {
  type AppLockStatus,
  AppUnlockStatusContext,
  useAppUnlocked,
} from '@/lib/app-unlock-status-context';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

type Status = AppLockStatus;

/** The sheet's dismissal report bound (`DISMISS_REPORT_TIMEOUT_MS` in `sheet.tsx`). */
const DISMISS_REPORT_TIMEOUT_MS = 1000;

const theme = vi.hoisted(() => ({ colors: { card: '#1F1F24' } }));
const platform = vi.hoisted(() => ({
  os: 'android' as string,
  backListeners: [] as (() => boolean)[],
}));
const appState = vi.hoisted(() => ({
  currentState: 'background',
  addEventListener: () => ({ remove: () => undefined }),
}));
const unlockStore = vi.hoisted(() => ({ preference: 'enabled' as string | null }));
const auth = vi.hoisted(() => ({
  hasHardwareAsync: vi.fn(() => Promise.resolve(true)),
  isEnrolledAsync: vi.fn(() => Promise.resolve(true)),
  getEnrolledLevelAsync: vi.fn(() => Promise.resolve(2)),
  authenticateAsync: vi.fn(() => Promise.resolve({ success: true })),
  SecurityLevel: { NONE: 0, SECRET: 1, BIOMETRIC_WEAK: 2, BIOMETRIC_STRONG: 3 },
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => theme.colors }));
vi.mock('expo-local-authentication', () => auth);
vi.mock('@/lib/auth/secure-store', () => ({
  getItemAsync: vi.fn(() => Promise.resolve(unlockStore.preference)),
  setItemAsync: vi.fn(() => Promise.resolve(undefined)),
  deleteItemAsync: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/auth/secure-store-read', () => ({
  readStoredValueWithRetry: vi.fn(() => Promise.resolve(unlockStore.preference)),
}));
vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return platform.os;
    },
  },
  View: 'View',
  AppState: appState,
  BackHandler: {
    addEventListener: (_event: string, listener: () => boolean) => {
      platform.backListeners.push(listener);
      return {
        remove: () => {
          const index = platform.backListeners.indexOf(listener);
          if (index !== -1) {
            platform.backListeners.splice(index, 1);
          }
        },
      };
    },
  },
}));

// The same native-sheet model `sheet.mounted.test.tsx` pins: `index` drives the
// native presentation and `nativeSheet.dismiss()` reports the finished
// dismissal through the wrapper's close/dismiss props.
const nativeSheet = vi.hoisted(() => ({
  dismiss: (): void => undefined,
  backdropTap: (): void => undefined,
}));

vi.mock('@expo/ui/community/bottom-sheet', () => {
  type NativeSheetProps = {
    index: number;
    dismissGestures?: boolean;
    onClose?: () => void;
    onDismiss?: () => void;
    onBackdropTap?: () => void;
    children?: ReactNode;
  };

  function NativeSheetStub(props: NativeSheetProps) {
    const { index, dismissGestures = true, onClose, onDismiss, onBackdropTap } = props;
    const [presented, setPresented] = useState(index >= 0);
    const closedRef = useRef(index < 0);
    const closeRef = useRef(onClose);
    closeRef.current = onClose;
    const dismissRef = useRef(onDismiss);
    dismissRef.current = onDismiss;

    useEffect(() => {
      if (index === -1) {
        setPresented(false);
      } else {
        closedRef.current = false;
        setPresented(true);
      }
    }, [index]);

    useEffect(() => {
      nativeSheet.dismiss = () => {
        if (closedRef.current) {
          return;
        }
        closedRef.current = true;
        setPresented(false);
        closeRef.current?.();
        dismissRef.current?.();
      };
      nativeSheet.backdropTap = () => {
        if (!dismissGestures) {
          return;
        }
        onBackdropTap?.();
      };
    });

    return createElement('BottomSheet', { ...props, presented });
  }

  return { BottomSheet: NativeSheetStub };
});

type SheetProps = Parameters<typeof Sheet>[0];

const mounted: { unmount: () => void }[] = [];
const queryClients = new WeakMap<ReactTestRenderer, QueryClient>();

function sheetElement(props: Partial<SheetProps>): ReactElement {
  const { children = createElement('View', { testID: 'sheet-content' }), ...rest } = props;
  // `createElement`'s typings require `children` inside the props object for a
  // component that declares it required.
  // eslint-disable-next-line react/no-children-prop -- createElement, not JSX
  return createElement(Sheet, { visible: true, onClose: () => undefined, children, ...rest });
}

function withStatus(status: Status, element: ReactElement): ReactElement {
  return createElement(AppUnlockStatusContext.Provider, { value: status }, element);
}

async function mount(
  props: Partial<SheetProps> = {},
  status: Status = 'unlocked'
): Promise<Awaited<ReturnType<typeof renderWithProviders>>> {
  const ui = await renderWithProviders(withStatus(status, sheetElement(props)));
  mounted.push(ui);
  queryClients.set(ui.renderer, ui.queryClient);
  return ui;
}

async function updateSheet(
  renderer: ReactTestRenderer,
  props: Partial<SheetProps>,
  status: Status = 'unlocked'
): Promise<void> {
  const queryClient = queryClients.get(renderer);
  if (!queryClient) {
    throw new Error('renderer was not mounted through mount()');
  }
  await act(async () => {
    renderer.update(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        withStatus(status, sheetElement(props))
      )
    );
    await Promise.resolve();
  });
}

function sheet(renderer: ReactTestRenderer): ReactTestInstance | undefined {
  return renderer.root.findAll(node => (node.type as string) === 'BottomSheet')[0];
}

function contentCount(renderer: ReactTestRenderer): number {
  return renderer.root.findAllByProps({ testID: 'sheet-content' }).length;
}

function hiddenContentFrames(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAll(
    node =>
      node.props.accessibilityElementsHidden === true &&
      node.props.importantForAccessibility === 'no-hide-descendants'
  );
}

async function reportDismiss(): Promise<void> {
  await act(async () => {
    nativeSheet.dismiss();
    await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  platform.os = 'android';
  platform.backListeners.length = 0;
  appState.currentState = 'background';
  unlockStore.preference = 'enabled';
  nativeSheet.dismiss = () => undefined;
  nativeSheet.backdropTap = () => undefined;
  for (const ui of mounted.splice(0)) {
    ui.unmount();
  }
});

describe('Sheet under Biometric App Lock', () => {
  it.each(['locked', 'preference-loading'] as const)(
    'never presents or renders children while status is %s',
    async status => {
      const { renderer } = await mount({ visible: true }, status);

      expect(sheet(renderer)).toBeUndefined();
      expect(contentCount(renderer)).toBe(0);

      await updateSheet(renderer, { visible: true }, 'unlocked');
      expect(sheet(renderer)?.props.index).toBe(0);
      expect(sheet(renderer)?.props.presented).toBe(true);
      expect(contentCount(renderer)).toBe(1);
    }
  );

  it('dismisses an open sheet without calling the caller when the lock engages, then re-presents on unlock', async () => {
    const onClose = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();
    const { renderer } = await mount({ visible: true, onClose, onDismiss });
    expect(sheet(renderer)?.props.index).toBe(0);
    expect(contentCount(renderer)).toBe(1);

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'locked');

    expect(sheet(renderer)?.props.index).toBe(-1);
    expect(sheet(renderer)?.props.presented).toBe(false);
    expect(contentCount(renderer)).toBe(1);
    const [hidden] = hiddenContentFrames(renderer);
    expect(hidden?.props.pointerEvents).toBe('none');
    expect(hidden?.props.style).toEqual({ flexGrow: 1, opacity: 0 });
    expect(onClose).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();

    await reportDismiss();

    expect(sheet(renderer)?.props.index).toBe(-1);
    expect(sheet(renderer)?.props.presented).toBe(false);
    expect(contentCount(renderer)).toBe(1);
    expect(hiddenContentFrames(renderer)).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'unlocked');

    expect(sheet(renderer)?.props.index).toBe(0);
    expect(sheet(renderer)?.props.presented).toBe(true);
    expect(contentCount(renderer)).toBe(1);
    expect(hiddenContentFrames(renderer)).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('keeps a mounted draft across the lock and restores it on unlock', async () => {
    function DraftInput() {
      const [value, setValue] = useState('');
      return createElement('DraftInputView', {
        testID: 'sheet-content',
        value,
        onChangeText: setValue,
      });
    }
    const onClose = vi.fn<() => void>();
    const { renderer } = await mount({
      visible: true,
      onClose,
      children: createElement(DraftInput),
    });
    const input = renderer.root.findAllByType('DraftInputView')[0];
    if (!input) {
      throw new Error('draft input was not mounted');
    }
    await act(async () => {
      const onChangeText = input.props.onChangeText as (value: string) => void;
      onChangeText('in-progress');
      await Promise.resolve();
    });
    expect(renderer.root.findAllByType('DraftInputView')[0]?.props.value).toBe('in-progress');

    await updateSheet(
      renderer,
      { visible: true, onClose, children: createElement(DraftInput) },
      'locked'
    );
    await reportDismiss();
    expect(contentCount(renderer)).toBe(1);

    await updateSheet(
      renderer,
      { visible: true, onClose, children: createElement(DraftInput) },
      'unlocked'
    );

    expect(sheet(renderer)?.props.index).toBe(0);
    expect(renderer.root.findAllByType('DraftInputView')[0]?.props.value).toBe('in-progress');
  });

  it('waits for the in-flight lock dismissal before re-presenting when unlocked', async () => {
    const onClose = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();
    const { renderer } = await mount({ visible: true, onClose, onDismiss });

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'locked');
    expect(sheet(renderer)?.props.index).toBe(-1);

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'unlocked');
    // Unlocking before the native dismissal reports must not race the sheet.
    expect(sheet(renderer)?.props.index).toBe(-1);
    expect(sheet(renderer)?.props.presented).toBe(false);

    await reportDismiss();

    expect(sheet(renderer)?.props.index).toBe(0);
    expect(sheet(renderer)?.props.presented).toBe(true);
    expect(contentCount(renderer)).toBe(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('ignores a late settled lock dismissal report while locked and closes a genuine dismissal after unlock', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();
    const { renderer } = await mount({ visible: true, onClose, onDismiss });

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'locked');
    expect(sheet(renderer)?.props.index).toBe(-1);

    // The deadline settles the lock dismissal without a native report.
    await act(async () => {
      vi.advanceTimersByTime(DISMISS_REPORT_TIMEOUT_MS);
      await Promise.resolve();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(contentCount(renderer)).toBe(1);

    // The settled dismissal reports late through the retained native instance
    // while the app is still locked; it must not end the dormant host.
    await reportDismiss();
    expect(onClose).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(sheet(renderer)?.props.index).toBe(-1);
    expect(sheet(renderer)?.props.presented).toBe(false);
    expect(contentCount(renderer)).toBe(1);

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'unlocked');
    expect(sheet(renderer)?.props.index).toBe(0);
    expect(sheet(renderer)?.props.presented).toBe(true);

    // A genuine dismissal on the live presentation reports once.
    await reportDismiss();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(sheet(renderer)).toBeUndefined();
  });

  it('ignores a late settled lock dismissal report after unlock and still closes a genuine dismissal', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();
    const { renderer } = await mount({ visible: true, onClose, onDismiss });

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'locked');
    expect(sheet(renderer)?.props.index).toBe(-1);

    // The deadline settles the lock dismissal without a native report.
    await act(async () => {
      vi.advanceTimersByTime(DISMISS_REPORT_TIMEOUT_MS);
      await Promise.resolve();
    });

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'unlocked');
    expect(sheet(renderer)?.props.index).toBe(0);
    expect(sheet(renderer)?.props.presented).toBe(true);

    // The settled dismissal reports late through the retained native instance
    // after unlock re-presented it; it must not end the live sheet.
    await reportDismiss();
    expect(onClose).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(sheet(renderer)?.props.index).toBe(0);
    expect(sheet(renderer)?.props.presented).toBe(true);
    expect(contentCount(renderer)).toBe(1);

    // Consuming that late report disarms the fence, so a genuine dismissal on
    // the re-presented sheet reports once.
    await reportDismiss();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(sheet(renderer)).toBeUndefined();
  });

  it('closes on a requested dismissal after unlock while the Android fence is armed', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();
    const { renderer } = await mount({ visible: true, onClose, onDismiss });

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'locked');
    await act(async () => {
      vi.advanceTimersByTime(DISMISS_REPORT_TIMEOUT_MS);
      await Promise.resolve();
    });
    expect(sheet(renderer)?.props.index).toBe(-1);

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'unlocked');
    expect(sheet(renderer)?.props.index).toBe(0);
    expect(sheet(renderer)?.props.presented).toBe(true);

    // The timed-out dismissal never reported; the user's Android dismissal
    // asks first and clears the fence before its native report arrives.
    const node = sheet(renderer);
    if (!node) {
      throw new Error('sheet not rendered');
    }
    await act(async () => {
      expect((node.props.onRequestDismiss as () => boolean)()).toBe(true);
      await Promise.resolve();
    });
    await reportDismiss();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(sheet(renderer)).toBeUndefined();
  });

  it('closes on a genuine native dismissal after a dormant lock timeout without a request', async () => {
    vi.useFakeTimers();
    // On iOS a native swipe reports straight through close/dismiss, without
    // passing the request-dismiss path that clears the settled-dismissal guard.
    platform.os = 'ios';
    const onClose = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();
    const { renderer } = await mount({ visible: true, onClose, onDismiss });

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'locked');
    expect(sheet(renderer)?.props.index).toBe(-1);

    await act(async () => {
      vi.advanceTimersByTime(DISMISS_REPORT_TIMEOUT_MS);
      await Promise.resolve();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(contentCount(renderer)).toBe(1);

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'unlocked');
    expect(sheet(renderer)?.props.index).toBe(0);
    expect(sheet(renderer)?.props.presented).toBe(true);

    // The timed-out lock dismissal never reports back; the user's native swipe
    // on the re-presented sheet must still close it and reach the caller.
    await reportDismiss();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(sheet(renderer)).toBeUndefined();
    expect(contentCount(renderer)).toBe(0);
  });

  it('delivers caller close and dismiss callbacks when closed while locked, and never re-presents', async () => {
    const onClose = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();
    const { renderer } = await mount({ visible: true, onClose, onDismiss });

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'locked');
    await updateSheet(renderer, { visible: false, onClose, onDismiss }, 'locked');
    await reportDismiss();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(sheet(renderer)).toBeUndefined();

    await updateSheet(renderer, { visible: false, onClose, onDismiss }, 'unlocked');
    expect(sheet(renderer)).toBeUndefined();
    expect(contentCount(renderer)).toBe(0);
  });

  it('delivers caller close and dismiss callbacks when closed after the lock dismissal settled', async () => {
    const onClose = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();
    const { renderer } = await mount({ visible: true, onClose, onDismiss });

    await updateSheet(renderer, { visible: true, onClose, onDismiss }, 'locked');
    await reportDismiss();
    expect(sheet(renderer)?.props.index).toBe(-1);
    expect(sheet(renderer)?.props.presented).toBe(false);
    expect(contentCount(renderer)).toBe(1);
    expect(hiddenContentFrames(renderer)).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();

    await updateSheet(renderer, { visible: false, onClose, onDismiss }, 'locked');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(sheet(renderer)).toBeUndefined();

    await updateSheet(renderer, { visible: false, onClose, onDismiss }, 'unlocked');
    expect(sheet(renderer)).toBeUndefined();
    expect(contentCount(renderer)).toBe(0);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it.each(['preference-loading', 'locked'] as const)(
    'does not synthesize callbacks when a sheet closes before ever presenting while %s',
    async status => {
      const onClose = vi.fn<() => void>();
      const onDismiss = vi.fn<() => void>();
      const { renderer } = await mount({ visible: true, onClose, onDismiss }, status);
      expect(sheet(renderer)).toBeUndefined();

      await updateSheet(renderer, { visible: false, onClose, onDismiss }, status);

      expect(onClose).not.toHaveBeenCalled();
      expect(onDismiss).not.toHaveBeenCalled();
      expect(sheet(renderer)).toBeUndefined();
      expect(contentCount(renderer)).toBe(0);

      await updateSheet(renderer, { visible: false, onClose, onDismiss }, 'unlocked');
      expect(onClose).not.toHaveBeenCalled();
      expect(onDismiss).not.toHaveBeenCalled();
    }
  );

  it('ignores Android Back while locked', async () => {
    const onClose = vi.fn<() => void>();
    const onRequestDismiss = vi.fn(() => true);
    const { renderer } = await mount({ visible: true, onClose, onRequestDismiss });

    await updateSheet(renderer, { visible: true, onClose, onRequestDismiss }, 'locked');

    const listener = platform.backListeners.at(-1);
    if (!listener) {
      throw new Error('no app-level back listener registered');
    }
    let handled = true;
    await act(async () => {
      handled = listener();
      await Promise.resolve();
    });
    expect(handled).toBe(false);

    expect(onRequestDismiss).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(sheet(renderer)?.props.index).toBe(-1);
  });

  it('ignores the iOS backdrop tap while locked', async () => {
    platform.os = 'ios';
    const onClose = vi.fn<() => void>();
    const onRequestDismiss = vi.fn(() => true);
    const { renderer } = await mount({ visible: true, onClose, onRequestDismiss });

    await updateSheet(renderer, { visible: true, onClose, onRequestDismiss }, 'locked');

    await act(async () => {
      nativeSheet.backdropTap();
      await Promise.resolve();
    });

    expect(onRequestDismiss).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(sheet(renderer)?.props.index).toBe(-1);
  });

  it('hides a sheet under the real AppUnlockProvider while the stored preference locks the app', async () => {
    unlockStore.preference = 'enabled';
    function Probe() {
      return createElement('UnlockedProbe', { unlocked: useAppUnlocked() });
    }
    const onClose = vi.fn<() => void>();
    const ui = await renderWithProviders(
      createElement(AppUnlockProvider, {
        promptMessage: 'Unlock Kilo',
        // eslint-disable-next-line react/no-children-prop -- createElement, not JSX
        children: [createElement(Probe), sheetElement({ visible: true, onClose })],
      })
    );
    mounted.push(ui);

    await waitFor(
      () =>
        ui.renderer.root.findAll(node => (node.type as string) === 'UnlockedProbe')[0]?.props
          .unlocked === false
    );

    expect(sheet(ui.renderer)).toBeUndefined();
    expect(contentCount(ui.renderer)).toBe(0);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps the sheet available under the real AppUnlockProvider when the lock is disabled', async () => {
    unlockStore.preference = 'disabled';
    function Probe() {
      return createElement('UnlockedProbe', { unlocked: useAppUnlocked() });
    }
    const ui = await renderWithProviders(
      createElement(AppUnlockProvider, {
        promptMessage: 'Unlock Kilo',
        // eslint-disable-next-line react/no-children-prop -- createElement, not JSX
        children: [createElement(Probe), sheetElement({ visible: true })],
      })
    );
    mounted.push(ui);

    await waitFor(
      () =>
        ui.renderer.root.findAll(node => (node.type as string) === 'UnlockedProbe')[0]?.props
          .unlocked === true
    );

    expect(sheet(ui.renderer)?.props.index).toBe(0);
    expect(contentCount(ui.renderer)).toBe(1);
  });
});
