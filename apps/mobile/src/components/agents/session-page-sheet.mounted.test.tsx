import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionPageSheet } from './session-page-sheet';

// Mutated between tests so one suite can prove both platform branches and the
// Android top-inset padding.
const reactNativeMock = vi.hoisted(() => ({
  Platform: { OS: 'ios' as string },
}));
const safeAreaMock = vi.hoisted(() => ({
  useSafeAreaInsets: vi.fn(() => ({ top: 0, bottom: 0 })),
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ background: '#000' }),
}));
vi.mock('react-native', () => ({
  // Sheet registers the app-level Android Back listener while it is visible.
  BackHandler: { addEventListener: vi.fn(() => ({ remove: () => undefined })) },
  View: 'View',
  Platform: reactNativeMock.Platform,
  I18nManager: { isRTL: false },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: safeAreaMock.useSafeAreaInsets,
}));
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'StateSurface' }));
// The sheet renders the focus sink before its content; the sink's own suite
// covers what it does, so this one only needs a host element for it.
vi.mock('./sheet-focus-sink', () => ({ SheetFocusSink: 'SheetFocusSink' }));
vi.mock('@/components/sheet-header', () => ({
  SheetHeader: 'SheetHeader',
}));

function sheetElement(
  props: {
    onClose?: () => void;
    onDismiss?: () => void;
    onRequestDismiss?: () => boolean;
    dismissible?: boolean;
    children?: ReactElement | null;
  } = {}
): ReactElement {
  return createElement(SessionPageSheet, {
    visible: true,
    onClose: props.onClose ?? vi.fn<() => void>(),
    onDismiss: props.onDismiss,
    onRequestDismiss: props.onRequestDismiss,
    dismissible: props.dismissible,
    // eslint-disable-next-line react/no-children-prop -- tsgo requires `children` in the props object, not the third argument.
    children: props.children ?? null,
  });
}

async function mountSheet(
  props: {
    onClose?: () => void;
    onDismiss?: () => void;
    onRequestDismiss?: () => boolean;
    dismissible?: boolean;
    children?: ReactElement | null;
  } = {}
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(sheetElement(props));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

/** The sheet's dismissal request answers whether it may close. */
function booleanHandler(value: unknown): () => boolean {
  if (typeof value !== 'function') {
    throw new TypeError('expected a handler prop');
  }
  return value as () => boolean;
}

/** A host stub keeps the component's own props untyped; these suites call one handler each. */
function voidHandler(value: unknown): () => void {
  if (typeof value !== 'function') {
    throw new TypeError('expected a handler prop');
  }
  return value as () => void;
}

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

function findByTestID(
  root: TestRenderer.ReactTestInstance,
  testID: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => node.props.testID === testID);
}

/** The nearest host element above `node`: the native view it renders inside. */
function hostParent(node: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance | null {
  let parent = node.parent;
  while (parent && typeof parent.type !== 'string') {
    parent = parent.parent;
  }
  return parent;
}

function sheet(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
  const found = findByType(root, 'BottomSheet');
  if (!found[0]) {
    throw new Error('BottomSheet not found');
  }
  return found[0];
}

function press(instance: TestRenderer.ReactTestInstance, key: string): void {
  const handler = voidHandler(instance.props[key]);
  act(() => {
    handler();
  });
}

beforeEach(() => {
  reactNativeMock.Platform.OS = 'ios';
  safeAreaMock.useSafeAreaInsets.mockReturnValue({ top: 0, bottom: 0 });
});

describe('SessionPageSheet mounted', () => {
  it('renders the native full-window sheet on iOS and preserves onDismiss', async () => {
    const onClose = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();
    const renderer = await mountSheet({ onClose, onDismiss });

    const sheetNode = sheet(renderer.root);
    // One detent, the whole window, and no drag indicator: the surface owns the
    // top of its own window with the caller's SheetHeader.
    expect(sheetNode.props.snapPoints).toEqual(['100%']);
    expect(sheetNode.props.handleComponent).toBeNull();
    expect(sheetNode.props.index).toBe(0);
    expect(sheetNode.props.backgroundStyle).toEqual({ backgroundColor: '#000' });
    act(() => {
      (sheetNode.props.onClose as () => void)();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const surface = findByTestID(renderer.root, 'session-page-sheet-surface');
    expect(surface).toHaveLength(1);
    // iOS presents the sheet below the status bar, so the surface pads nothing.
    expect(surface[0]?.props.style).toEqual({ paddingTop: 0 });

    renderer.unmount();
  });

  it.each(['ios', 'android'])(
    'keeps the StateSurface as the %s sheet content root inside one content frame',
    async platform => {
      reactNativeMock.Platform.OS = platform;
      const renderer = await mountSheet({
        children: createElement('SheetHeader', { title: 'Details' }),
      });
      const surfaces = findByType(renderer.root, 'StateSurface');
      const frames = findByType(renderer.root, 'View');
      expect(surfaces).toHaveLength(1);
      expect(frames).toHaveLength(1);
      expect(surfaces[0] && hostParent(surfaces[0])).toBe(frames[0]);
      expect(frames[0] && hostParent(frames[0])).toBe(sheet(renderer.root));
      // The full-window sheet keeps the Android-only width cap off the frame.
      expect(frames[0]?.props.className).toBeUndefined();
      expect(frames[0]?.props.style).toEqual({ flexGrow: 1 });
      expect(surfaces[0]?.props.className).toBe('flex-1 bg-background');
      expect(findByType(renderer.root, 'SheetHeader')[0]?.parent).toBe(surfaces[0]);
      act(() => {
        renderer.unmount();
      });
    }
  );

  it('renders an opaque full-window sheet on Android', async () => {
    reactNativeMock.Platform.OS = 'android';
    const onClose = vi.fn<() => void>();
    const renderer = await mountSheet({ onClose });

    const sheetNode = sheet(renderer.root);
    expect(sheetNode.props.snapPoints).toEqual(['100%']);
    act(() => {
      (sheetNode.props.onClose as () => void)();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const surface = findByTestID(renderer.root, 'session-page-sheet-surface');
    expect(surface).toHaveLength(1);
    // flex-1 keeps the surface at the full window height.
    expect(surface[0]?.props.className).toContain('flex-1');

    renderer.unmount();
  });

  it('pads the Android surface by the top inset', async () => {
    reactNativeMock.Platform.OS = 'android';
    safeAreaMock.useSafeAreaInsets.mockReturnValue({ top: 24, bottom: 34 });

    const renderer = await mountSheet();
    const surface = findByTestID(renderer.root, 'session-page-sheet-surface')[0];
    // The padding keeps the content below the system status bar.
    expect(surface?.props.style).toEqual({ paddingTop: 24 });
    // The surface clears the status bar, so the sheet must not reserve that inset
    // too: Android reads a dialog window's insets only after the sheet measured
    // itself, and the sheet then shrank by the status bar and moved its whole
    // content — header included — after it had already appeared.
    expect(sheet(renderer.root).props.contentOwnsTopInset).toBe(true);

    renderer.unmount();
  });

  it('never lets a drag dismiss the sheet, and forwards the requested dismissal', async () => {
    const onRequestDismiss = vi.fn(() => false);
    const renderer = await mountSheet({ onRequestDismiss });

    const sheetNode = sheet(renderer.root);
    // A full-window sheet owns a form's scroll view: on iOS the native sheet
    // claims every downward drag that starts over it, so the gesture is off.
    expect(sheetNode.props.dismissGestures).toBe(false);
    // Back (and the Android scrim) stay, so the sheet is never a dead end.
    expect(sheetNode.props.enablePanDownToClose).toBe(true);
    // The form decides whether that requested dismissal really closes it.
    const requestDismiss = booleanHandler(sheetNode.props.onRequestDismiss);
    expect(requestDismiss()).toBe(false);
    expect(onRequestDismiss).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('lets a read-only surface dismiss on a drag', async () => {
    const renderer = await mountSheet({ dismissible: true });

    const sheetNode = sheet(renderer.root);
    expect(sheetNode.props.dismissGestures).toBe(true);
    expect(sheetNode.props.enablePanDownToClose).toBe(true);

    renderer.unmount();
  });

  it('keeps the drag off a sheet that asks before closing', async () => {
    // A drag has already taken the native sheet down when the question is asked,
    // so a refused request could only answer Keep editing into an empty window.
    const onRequestDismiss = vi.fn(() => false);
    const renderer = await mountSheet({ dismissible: true, onRequestDismiss });

    const sheetNode = sheet(renderer.root);
    expect(sheetNode.props.dismissGestures).toBe(false);
    // The dismissal paths that ask first stay reachable, and the caller still
    // decides the answer.
    expect(sheetNode.props.enablePanDownToClose).toBe(true);
    expect(booleanHandler(sheetNode.props.onRequestDismiss)()).toBe(false);
    expect(onRequestDismiss).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('closes when the sheet dismisses', async () => {
    reactNativeMock.Platform.OS = 'android';
    const onClose = vi.fn<() => void>();
    const renderer = await mountSheet({ onClose });

    // Android Back, a swipe down and a backdrop tap all route through the
    // native sheet's one close path.
    await act(async () => {
      await Promise.resolve();
      press(sheet(renderer.root), 'onClose');
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('keeps SheetHeader as the first visible surface child and routes Done to onClose', async () => {
    reactNativeMock.Platform.OS = 'android';
    const onClose = vi.fn<() => void>();
    const renderer = await mountSheet({
      onClose,
      children: createElement('SheetHeader', {
        title: 'Details',
        onDone: onClose,
        doneLabel: 'Done',
      }),
    });

    const surface = findByTestID(renderer.root, 'session-page-sheet-surface')[0];
    // The sink leads the tree but paints nothing and takes no space, so the
    // header is still the first thing the sheet shows. Read the surface's own
    // children in order and drop the sink: the header must be what remains.
    const ordered = (surface?.children ?? []).map(child =>
      typeof child === 'object' ? String(child.type) : ''
    );
    const firstVisible = ordered.find(type => type !== '' && type !== 'SheetFocusSink');
    expect(firstVisible).toBe('SheetHeader');

    const header = findByType(renderer.root, 'SheetHeader')[0];
    if (!header) {
      throw new Error('header not found');
    }
    await act(async () => {
      await Promise.resolve();
      press(header, 'onDone');
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });
});
