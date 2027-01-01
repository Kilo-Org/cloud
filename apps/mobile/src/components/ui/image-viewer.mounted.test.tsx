import { type ComponentProps, createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ImageViewer } from './image-viewer';
import { AccessibleStatus } from '@/components/ui/accessible-status';

const safeArea = vi.hoisted(() => ({ top: 0, bottom: 0, left: 0, right: 0 }));

vi.mock('react-native', () => ({
  // Sheet registers the app-level Android Back listener while it is visible.
  BackHandler: { addEventListener: vi.fn(() => ({ remove: () => undefined })) },
  I18nManager: { isRTL: false, doLeftAndRightSwapInRTL: true },
  Platform: { OS: 'android' as const },
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'StateSurface' }));
vi.mock('@/components/ui/icons', () => ({
  Share: 'Share',
  X: 'X',
  AlertCircle: 'AlertCircle',
}));
vi.mock('react-native-gesture-handler', () => ({
  GestureHandlerRootView: 'GestureHandlerRootView',
}));
vi.mock('react-native-zoom-toolkit', () => ({ ResumableZoom: 'ResumableZoom' }));
// `onSwipe` runs on the UI thread and hands the decision back through
// `scheduleOnRN`; run it inline so the test observes the real handler.
vi.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => {
    fn(...args);
  },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => safeArea,
}));
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#111827', mutedForeground: '#6b7280' }),
}));

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

/**
 * The outer header container: it keeps the border, background, and the fixed
 * vertical geometry (`paddingTop`/`height`); the controls row lives in an inner
 * wrapper that carries only the landscape side insets.
 */
function findHeaderContainer(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
  return root.find(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'View' &&
      typeof node.props.className === 'string' &&
      node.props.className.includes('border-b')
  );
}

function pressableByLabel(
  node: TestRenderer.ReactTestInstance,
  label: string
): TestRenderer.ReactTestInstance | undefined {
  return node.find(
    child =>
      typeof child.type === 'string' &&
      (child.type as string) === 'Pressable' &&
      child.props.accessibilityLabel === label
  );
}

function findRowWrapper(header: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
  const wrapper = header.children.find(
    (child): child is TestRenderer.ReactTestInstance =>
      typeof child !== 'string' &&
      typeof child.type === 'string' &&
      (child.type as string) === 'View'
  );
  if (!wrapper) {
    throw new Error('header row wrapper missing');
  }
  return wrapper;
}

async function mountViewer(
  props: Partial<ComponentProps<typeof ImageViewer>>
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(
      createElement(ImageViewer, {
        visible: true,
        uri: 'file:///cache/photo.png',
        filename: 'photo.png',
        onClose: () => undefined,
        ...props,
      })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

describe('ImageViewer mounted', () => {
  beforeEach(() => {
    Object.assign(safeArea, { top: 0, bottom: 0, left: 0, right: 0 });
  });

  it('shows the Image unavailable fallback and keeps Share enabled on decode failure', async () => {
    const onShare = vi.fn<() => void>();
    const renderer = await mountViewer({ onShare });

    const images = findByType(renderer.root, 'Image');
    expect(images).toHaveLength(1);

    const image = images[0];
    if (!image) {
      throw new Error('viewer Image missing');
    }
    await act(async () => {
      await Promise.resolve();
      (image.props.onError as () => void)();
    });

    expect(findByType(renderer.root, 'Image')).toHaveLength(0);
    expect(findByType(renderer.root, 'StateSurface')).toHaveLength(1);
    expect(findByType(renderer.root, 'CenteredState')).toHaveLength(1);
    const alert = findByType(renderer.root, 'AlertCircle');
    expect(alert).toHaveLength(1);
    expect(alert[0]?.props.color).toBe('#ffffff');
    const unavailable = findByType(renderer.root, 'Text').filter(
      node => node.props.children === 'Image unavailable'
    );
    expect(unavailable).toHaveLength(1);
    expect(unavailable[0]?.props.className).toContain('text-white');

    // The row announces through AccessibleStatus: one polite live region on
    // Android carrying the same white text, not the destructive error tone.
    const statuses = renderer.root.findAll(node => node.type === AccessibleStatus);
    expect(statuses).toHaveLength(1);
    const fallbackStatus = statuses[0];
    if (!fallbackStatus) {
      throw new Error('fallback AccessibleStatus not found');
    }
    expect(fallbackStatus.props.message).toBe('Image unavailable');
    const announced = findByType(fallbackStatus, 'Text');
    expect(announced).toHaveLength(1);
    expect(announced[0]?.props.accessibilityLiveRegion).toBe('polite');
    expect(announced[0]?.props.className).toContain('text-white');
    expect(announced[0]?.props.className).not.toContain('text-destructive');

    const share = findByType(renderer.root, 'Pressable').find(
      node =>
        typeof node.props.accessibilityLabel === 'string' &&
        node.props.accessibilityLabel.startsWith('Share ')
    );
    expect(share).toBeDefined();
    expect(share?.props.disabled).toBe(false);
    expect(share?.props.accessibilityState).toEqual({ disabled: false, busy: false });

    renderer.unmount();
  });

  it('shows the unavailable row immediately on decode error and clears it in the same commit a renewed uri lands', async () => {
    const renderer = await mountViewer({});

    const image = findByType(renderer.root, 'Image')[0];
    if (!image) {
      throw new Error('viewer Image missing');
    }
    await act(async () => {
      await Promise.resolve();
      (image.props.onError as () => void)();
    });

    expect(findByType(renderer.root, 'Image')).toHaveLength(0);
    expect(
      findByType(renderer.root, 'Text').filter(node => node.props.children === 'Image unavailable')
    ).toHaveLength(1);

    await act(async () => {
      await Promise.resolve();
      renderer.update(
        createElement(ImageViewer, {
          visible: true,
          uri: 'file:///cache/renewed.png',
          filename: 'photo.png',
          onClose: () => undefined,
        })
      );
    });

    expect(findByType(renderer.root, 'Image')).toHaveLength(1);
    expect(findByType(renderer.root, 'Image')[0]?.props.source).toEqual({
      uri: 'file:///cache/renewed.png',
    });
    expect(
      findByType(renderer.root, 'Text').filter(node => node.props.children === 'Image unavailable')
    ).toHaveLength(0);

    renderer.unmount();
  });

  it('renders the share error through AccessibleStatus with white pill text', async () => {
    const renderer = await mountViewer({
      shareError: 'Failed to share file. Please try again.',
    });

    const statuses = renderer.root.findAll(node => node.type === AccessibleStatus);
    expect(statuses).toHaveLength(1);
    const status = statuses[0];
    if (!status) {
      throw new Error('AccessibleStatus not found');
    }
    expect(status.props.message).toBe('Failed to share file. Please try again.');
    expect(status.props.className).toBe('text-center text-sm text-white dark:text-neutral-900');

    const text = findByType(status, 'Text');
    expect(text).toHaveLength(1);
    expect(text[0]?.props.className).toContain('text-white');
    expect(text[0]?.props.className).not.toContain('text-destructive');

    renderer.unmount();
  });

  it('pads the Android header by the window top inset and tells the sheet its content owns it', async () => {
    safeArea.top = 24;
    const renderer = await mountViewer({ onShare: () => undefined });

    const header = findHeaderContainer(renderer.root);
    expect(header.props.style).toEqual({ paddingTop: 24, height: 80 });
    const sheet = findByType(renderer.root, 'BottomSheet')[0];
    if (!sheet) {
      throw new Error('BottomSheet missing');
    }
    expect(sheet.props.contentOwnsTopInset).toBe(true);

    renderer.unmount();
  });

  it('keeps the header geometry keys and a styleless row wrapper at zero side insets', async () => {
    const renderer = await mountViewer({ onShare: () => undefined });

    // Portrait no-op: the outer container keeps its fixed vertical geometry and
    // the row wrapper's style collapses to undefined (an inline 0 would
    // override the wrapper's `px-4` className gutter).
    const header = findHeaderContainer(renderer.root);
    expect(header.props.style).toEqual({ paddingTop: 0, height: 56 });
    const wrapper = findRowWrapper(header);
    expect(wrapper.props.style).toBeUndefined();
    expect(wrapper.props.className).toContain('px-4');
    expect(wrapper.props.className).toContain('flex-row');
    expect(wrapper.props.className).toContain('justify-between');

    renderer.unmount();
  });

  it('dismisses on a vertical swipe and ignores a horizontal one', async () => {
    const onClose = vi.fn<() => void>();
    const renderer = await mountViewer({ onClose });

    const zoomSurface = findByType(renderer.root, 'ResumableZoom')[0];
    if (!zoomSurface) {
      throw new Error('zoom surface missing');
    }
    const onSwipe = zoomSurface.props.onSwipe as (direction: string) => void;

    await act(async () => {
      await Promise.resolve();
      onSwipe('left');
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      await Promise.resolve();
      onSwipe('down');
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('exposes the viewed image to screen readers with its filename', async () => {
    const renderer = await mountViewer({ filename: 'holiday-photo.png' });

    const images = findByType(renderer.root, 'Image');
    expect(images).toHaveLength(1);
    const image = images[0];
    if (!image) {
      throw new Error('viewer Image missing');
    }
    expect(image.props.accessible).toBe(true);
    expect(image.props.accessibilityRole).toBe('image');
    expect(image.props.accessibilityLabel).toBe('holiday-photo.png');

    renderer.unmount();
  });

  it('does not mount the zoom surface while closed', async () => {
    const renderer = await mountViewer({ visible: false });

    expect(findByType(renderer.root, 'ResumableZoom')).toHaveLength(0);

    renderer.unmount();
  });

  it('pads the header row by the landscape side insets and keeps the controls inside it', async () => {
    safeArea.left = 47;
    safeArea.right = 59;
    const renderer = await mountViewer({ onShare: () => undefined });

    // The side insets land on the row wrapper so they ADD to its `px-4`
    // gutter (an inline padding on the container would override the class);
    // the fixed vertical geometry stays on the outer container, so a rotation
    // never shifts the header height.
    const header = findHeaderContainer(renderer.root);
    expect(header.props.style).toEqual({ paddingTop: 0, height: 56 });
    const wrapper = findRowWrapper(header);
    expect(wrapper.props.style).toEqual({ paddingLeft: 47, paddingRight: 59 });
    expect(wrapper.props.className).toContain('px-4');
    const close = pressableByLabel(wrapper, 'Close photo.png');
    const share = pressableByLabel(wrapper, 'Share photo.png');
    expect(close?.parent).toBe(wrapper);
    expect(share?.parent).toBe(wrapper);

    renderer.unmount();
  });
});
