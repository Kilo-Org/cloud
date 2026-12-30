/* eslint-disable max-lines -- cohesive mounted suite: chip a11y contract and tappable-open paths share one strip harness */
import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { toast } from 'sonner-native';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { getShareFailureKind, shareLocalFile } from '@/lib/share-remote-file';

import { type AgentAttachment } from '@/lib/agent-attachments/use-agent-attachment-upload';
import { createAttachmentProgressStore } from '@/lib/agent-attachments/attachment-progress-store';
import type * as AttachmentChipDescription from '@/components/agents/attachment-chip-description';
import { describeAttachmentChip } from '@/components/agents/attachment-chip-description';
import { READ_CODE_CHARACTER_CAP } from '@/components/agents/mono-scroll-block-model';
import { AttachmentPreviewStrip, dragTargetIndex } from './attachment-preview-strip';

/**
 * The byte budget the bounded read uses: four bytes per character cap, the
 * worst-case UTF-8 expansion, so the decoded prefix always reaches the
 * character cap. Mirrors the component's module-local constant.
 */
const PREVIEW_READ_MAX_BYTES = READ_CODE_CHARACTER_CAP * 4;

const expoFileSystemMock = vi.hoisted(() => {
  const fileText = vi.fn(async () => {
    await Promise.resolve();
    return '# Hello';
  });
  // Bounded prefix read (FileHandle.readBytes): tests switch the verdict per case.
  const readBytes = vi.fn(() => Promise.resolve(new TextEncoder().encode('# Hello')));
  const handle = { readBytes, close: vi.fn() };
  // The native preview flow: a test switches the verdict per case.
  const previewBehavior = {
    canPreview: true,
    previewError: null as Error | null,
    exists: true,
    size: 1024,
  };
  type FileInstance = {
    uri: string;
    canPreview: Mock;
    preview: Mock;
    copy: Mock;
    delete: Mock;
  };
  const instances: FileInstance[] = [];
  const File = vi.fn(function FileMock(uri: string) {
    const instance = {
      uri,
      get exists() {
        return previewBehavior.exists;
      },
      get size() {
        return previewBehavior.size;
      },
      get extension() {
        const dot = uri.lastIndexOf('.');
        return dot === -1 ? '' : uri.slice(dot);
      },
      text: fileText,
      open: vi.fn(() => handle),
      canPreview: vi.fn(() => Promise.resolve(previewBehavior.canPreview)),
      preview: vi.fn(() =>
        previewBehavior.previewError !== null
          ? Promise.reject(previewBehavior.previewError)
          : Promise.resolve()
      ),
      copy: vi.fn(() => Promise.resolve()),
      delete: vi.fn(),
    };
    instances.push(instance as FileInstance);
    return instance;
  });
  return { fileText, readBytes, handle, File, previewBehavior, instances };
});

const actionSheetMock = vi.hoisted(() => {
  const showActionSheetWithOptions = vi.fn();
  return { showActionSheetWithOptions };
});

const reactNativeMock = vi.hoisted(() => ({
  Platform: { OS: 'ios' as string },
  useWindowDimensions: vi.fn(() => ({ width: 390, height: 844 })),
}));
const safeAreaMock = vi.hoisted(() => ({
  useSafeAreaInsets: vi.fn(() => ({ top: 0, bottom: 0 })),
}));

const gestureHandlerMock = vi.hoisted(() => {
  // One record per `Gesture.Pan()` call, in chip render order. Each builder
  // method is chainable and captures its callback so the test can fire
  // `onStart`/`onEnd` with a synthetic translation.
  const gestures: {
    onStart?: (event: { translationX: number }) => void;
    onEnd?: (event: { translationX: number }) => void;
  }[] = [];
  function makeGesture(): Record<string, unknown> {
    const record: (typeof gestures)[number] = {};
    const g: Record<string, unknown> = {};
    g.runOnJS = () => g;
    g.activateAfterLongPress = () => g;
    // eslint-disable-next-line promise/prefer-await-to-callbacks -- the mock captures the builder callback so the test can fire the drag
    g.onStart = (cb: unknown) => {
      record.onStart = cb as (typeof gestures)[number]['onStart'];
      return g;
    };
    // eslint-disable-next-line promise/prefer-await-to-callbacks -- the mock captures the builder callback so the test can fire the drag
    g.onEnd = (cb: unknown) => {
      record.onEnd = cb as (typeof gestures)[number]['onEnd'];
      return g;
    };
    gestures.push(record);
    return g;
  }
  return {
    gestures,
    reset: () => {
      gestures.length = 0;
    },
    makeGesture,
  };
});

const a11yMock = vi.hoisted(() => ({
  announceForA11y: vi.fn(),
  requestA11yFocus: vi.fn(),
}));

// The chip describes itself in its render body, so the call count is a direct
// probe of whether the memoized chip rendered again.
vi.mock('@/components/agents/attachment-chip-description', async importOriginal => {
  const actual = await importOriginal<typeof AttachmentChipDescription>();
  return { describeAttachmentChip: vi.fn(actual.describeAttachmentChip) };
});
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'View' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('react-native', () => ({
  // Sheet registers the app-level Android Back listener while it is visible.
  BackHandler: { addEventListener: vi.fn(() => ({ remove: () => undefined })) },
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  Platform: reactNativeMock.Platform,
  useWindowDimensions: reactNativeMock.useWindowDimensions,
}));
vi.mock('react-native-gesture-handler', () => ({
  Gesture: { Pan: gestureHandlerMock.makeGesture },
  GestureDetector: 'GestureDetector',
  ScrollView: 'ScrollView',
}));
vi.mock('@/lib/a11y/announce', () => a11yMock);
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: safeAreaMock.useSafeAreaInsets,
}));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  File: 'File',
  RotateCcw: 'RotateCcw',
  X: 'X',
}));
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    destructive: '#b91c1c',
    foreground: '#111827',
    mutedForeground: '#6b7280',
  }),
}));
vi.mock('@/components/ui/image-viewer', () => ({ ImageViewer: 'ImageViewer' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/agents/markdown-text', () => ({ MarkdownText: 'MarkdownText' }));
vi.mock('@/components/ui/selectable-text', () => ({ SelectableText: 'SelectableText' }));
vi.mock('expo-file-system', () => ({
  Directory: vi.fn(function DirectoryMock() {
    return { create: vi.fn() };
  }),
  File: expoFileSystemMock.File,
  FileMode: { ReadOnly: 'r' },
  Paths: { cache: 'file:///cache' },
}));
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA256' },
  digestStringAsync: vi.fn((_algorithm: string, value: string) => Promise.resolve(value)),
}));
vi.mock('@/lib/share-remote-file', () => ({
  getSafeCacheFilename: ({ id, filename }: { id: string; filename: string }) => `${id}-${filename}`,
  shareLocalFile: vi.fn(async () => {
    await Promise.resolve();
  }),
  getShareFailureKind: vi.fn(() => 'general'),
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@expo/react-native-action-sheet', () => ({
  useActionSheet: () => ({
    showActionSheetWithOptions: actionSheetMock.showActionSheetWithOptions,
  }),
}));

const { fileText } = expoFileSystemMock;
const { showActionSheetWithOptions } = actionSheetMock;

function makeAttachment(overrides: Partial<AgentAttachment>): AgentAttachment {
  return {
    id: 'a1',
    filename: 'doc.pdf',
    kind: 'document',
    extension: 'pdf',
    mimeType: 'application/pdf',
    size: 1024,
    localUri: 'file:///cache/doc.pdf',
    status: 'uploaded',
    progress: 1,
    remoteFilename: 'org/2026/07/uuid/doc.pdf',
    ...overrides,
  };
}

type Renderer = TestRenderer.ReactTestRenderer;

type Handlers = {
  onRemove?: () => void;
  onRetry?: () => void;
  onMove?: (id: string, direction: 'left' | 'right') => void;
  onReorder?: (fromIndex: number, toIndex: number) => void;
};

function stripElement(attachments: AgentAttachment[], handlers: Handlers = {}): ReactElement {
  return createElement(AttachmentPreviewStrip, {
    attachments,
    onRemove: handlers.onRemove ?? (() => undefined),
    onRetry: handlers.onRetry ?? (() => undefined),
    onMove: handlers.onMove ?? (() => undefined),
    onReorder: handlers.onReorder ?? (() => undefined),
  });
}

async function mount(attachments: AgentAttachment[], handlers: Handlers = {}): Promise<Renderer> {
  const ref: { current: Renderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(stripElement(attachments, handlers));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

/** The single accessible chip body — `find` throws when a chip is absent. */
function chipBody(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
  return root.find(
    node =>
      typeof node.type === 'string' &&
      ((node.type as string) === 'View' || (node.type as string) === 'Pressable') &&
      node.props.accessible === true
  );
}

/** Every accessible chip body, in chip render order. */
function chipBodies(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(
    node =>
      typeof node.type === 'string' &&
      ((node.type as string) === 'View' || (node.type as string) === 'Pressable') &&
      node.props.accessible === true
  );
}

/** Every chip wrapper carrying an `onLayout` width measurement. */
function layoutNodes(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.props.onLayout === 'function');
}

/** The hidden wrapper that isolates the chip body's visual descendants. */
function chipContentWrapper(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
  return root.find(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'View' &&
      node.props.importantForAccessibility === 'no-hide-descendants'
  );
}

function labeledPressables(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'Pressable' &&
      typeof node.props.accessibilityLabel === 'string'
  );
}

function pressableByLabel(
  root: TestRenderer.ReactTestInstance,
  label: string
): TestRenderer.ReactTestInstance | undefined {
  return labeledPressables(root).find(node => node.props.accessibilityLabel === label);
}

function nodesByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

/** The visible rounded card of each attachment chip (thumbnail or document). */
function chipSurfaces(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'View' &&
      typeof node.props.className === 'string' &&
      node.props.className.includes('rounded-lg border border-border')
  );
}

function findByTestID(
  root: TestRenderer.ReactTestInstance,
  testID: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => node.props.testID === testID);
}

async function pressBody(root: TestRenderer.ReactTestInstance): Promise<void> {
  const body = chipBody(root);
  await act(async () => {
    await Promise.resolve();
    (body.props.onPress as () => void)();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

function latestSheetHandler(): (index: number) => void {
  const calls = vi.mocked(showActionSheetWithOptions).mock.calls;
  const last = calls.at(-1);
  const handler = last?.[1];
  if (typeof handler !== 'function') {
    throw new TypeError('action sheet handler missing');
  }
  return handler;
}

function latestSheetOptions(): string[] {
  const calls = vi.mocked(showActionSheetWithOptions).mock.calls;
  const last = calls.at(-1);
  const config = last?.[0];
  if (config === undefined || typeof config !== 'object' || !('options' in config)) {
    throw new TypeError('action sheet options missing');
  }
  const { options } = config;
  if (!Array.isArray(options)) {
    throw new TypeError('action sheet options are not a list');
  }
  return options.map(String);
}

async function chooseSheetOptionByLabel(
  root: TestRenderer.ReactTestInstance,
  label: string
): Promise<void> {
  await pressBody(root);
  const options = latestSheetOptions();
  const index = options.indexOf(label);
  if (index === -1) {
    throw new Error(`option "${label}" missing from ${options.join(' | ')}`);
  }
  const handler = latestSheetHandler();
  await act(async () => {
    await Promise.resolve();
    handler(index);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

function markdownAttachment(overrides: Partial<AgentAttachment> = {}): AgentAttachment {
  return makeAttachment({
    filename: 'notes.md',
    kind: 'document',
    extension: 'md',
    mimeType: 'text/plain',
    localUri: 'file:///cache/notes.md',
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  gestureHandlerMock.reset();
  a11yMock.requestA11yFocus.mockReset();
  fileText.mockResolvedValue('# Hello');
  expoFileSystemMock.readBytes.mockReset();
  expoFileSystemMock.readBytes.mockResolvedValue(new TextEncoder().encode('# Hello'));
  expoFileSystemMock.handle.close.mockReset();
  expoFileSystemMock.previewBehavior.canPreview = true;
  expoFileSystemMock.previewBehavior.previewError = null;
  expoFileSystemMock.previewBehavior.exists = true;
  expoFileSystemMock.previewBehavior.size = 1024;
  expoFileSystemMock.instances.length = 0;
  reactNativeMock.Platform.OS = 'ios';
  reactNativeMock.useWindowDimensions.mockReturnValue({ width: 390, height: 844 });
  safeAreaMock.useSafeAreaInsets.mockReturnValue({ top: 0, bottom: 0 });
});

describe('AttachmentPreviewStrip — mounted accessibility contract', () => {
  it('exposes determinate progress value on a button while uploading', async () => {
    const renderer = await mount([makeAttachment({ status: 'uploading', progress: 0.42 })]);

    const body = chipBody(renderer.root);
    expect(body.props.accessibilityRole).toBe('button');
    expect(body.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 42 });
    expect(body.props.accessibilityState).toBeUndefined();
    expect(body.props.accessibilityLabel).toBe('doc.pdf, 42%');

    renderer.unmount();
  });

  it('announces and draws a file this device keeps as no upload at all', async () => {
    const renderer = await mount([
      makeAttachment({ kind: 'image', filename: 'photo.png', status: 'local', progress: null }),
    ]);

    const body = chipBody(renderer.root);
    expect(body.props.accessibilityLabel).toBe('photo.png, 1.02 kB');
    expect(body.props.accessibilityRole).toBe('button');
    expect(body.props.accessibilityState).toBeUndefined();
    expect(body.props.accessibilityValue).toBeUndefined();
    // No upload is under way, so the chip draws no spinner.
    expect(nodesByType(renderer.root, 'ActivityIndicator')).toHaveLength(0);
    expect(renderer.root.findAllByProps({ accessibilityState: { busy: true } })).toHaveLength(0);

    renderer.unmount();
  });

  it('exposes busy button semantics when progress is indeterminate', async () => {
    const renderer = await mount([makeAttachment({ status: 'uploading', progress: null })]);

    const body = chipBody(renderer.root);
    expect(body.props.accessibilityRole).toBe('button');
    expect(body.props.accessibilityState).toEqual({ busy: true });
    expect(body.props.accessibilityValue).toBeUndefined();
    expect(body.props.accessibilityLabel).toBe('doc.pdf, Uploading…');

    renderer.unmount();
  });

  it('labels a done image chip from describeAttachmentChip over a decorative thumbnail', async () => {
    const renderer = await mount([
      makeAttachment({ kind: 'image', filename: 'photo.png', status: 'uploaded', progress: 1 }),
    ]);

    const body = chipBody(renderer.root);
    expect(body.props.accessibilityLabel).toBe('photo.png, Uploaded');
    // Terminal states are static content — no progressbar semantics, but the
    // body is now tappable, so it announces as a button.
    expect(body.props.accessibilityRole).toBe('button');
    expect(body.props.accessibilityValue).toBeUndefined();

    const thumbnails = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'Image'
    );
    expect(thumbnails).toHaveLength(1);
    // The thumbnail stays decorative; the accessible body owns the label.
    expect(thumbnails[0]?.props.accessible).toBeUndefined();
    expect(thumbnails[0]?.props.accessibilityLabel).toBeUndefined();

    renderer.unmount();
  });

  it('removes the summary container role from the strip scroll view', async () => {
    const renderer = await mount([makeAttachment({})]);

    const scrollViews = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'ScrollView'
    );
    expect(scrollViews).toHaveLength(1);
    expect(scrollViews[0]?.props.accessibilityRole).toBeUndefined();
    expect(scrollViews[0]?.props.accessibilityLabel).toBeUndefined();

    renderer.unmount();
  });

  it('hides the chip body visual descendants so only the labeled body is announced', async () => {
    const renderer = await mount([makeAttachment({})]);

    const body = chipBody(renderer.root);
    expect(body.props.accessibilityLabel).toBe('doc.pdf, Uploaded');

    // One hidden wrapper per chip body: every visual child (Text nodes,
    // thumbnail, ActivityIndicator) lives inside it and is excluded from the
    // accessibility tree, so the body cannot produce duplicate announcements.
    const wrapper = chipContentWrapper(renderer.root);
    expect(wrapper.props.accessibilityElementsHidden).toBe(true);

    renderer.unmount();
  });

  it('exposes a labelled Retry and Remove control for a retryable failure', async () => {
    const onRetry = vi.fn<() => void>();
    const onRemove = vi.fn<() => void>();
    const renderer = await mount(
      [makeAttachment({ status: 'error', terminal: false, progress: null })],
      { onRetry, onRemove }
    );

    const body = chipBody(renderer.root);
    expect(body.props.accessibilityLabel).toBe('doc.pdf, Upload failed. Tap to retry.');

    const retry = pressableByLabel(renderer.root, 'Retry uploading doc.pdf');
    const remove = pressableByLabel(renderer.root, 'Remove attachment doc.pdf');
    expect(retry).toBeDefined();
    expect(remove).toBeDefined();
    expect(retry?.props.accessibilityRole).toBe('button');

    if (!retry || !remove) {
      throw new Error('Retry and Remove buttons must both render for a retryable chip');
    }
    await act(async () => {
      await Promise.resolve();
      (retry.props.onPress as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    await act(async () => {
      await Promise.resolve();
      (remove.props.onPress as () => void)();
    });
    expect(onRemove).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('omits Retry but keeps Remove for a non-retryable failure', async () => {
    const renderer = await mount([
      makeAttachment({ status: 'error', terminal: true, progress: null }),
    ]);

    const body = chipBody(renderer.root);
    expect(body.props.accessibilityLabel).toBe("doc.pdf, This file can't be uploaded.");

    const retry = pressableByLabel(renderer.root, 'Retry uploading doc.pdf');
    const remove = pressableByLabel(renderer.root, 'Remove attachment doc.pdf');
    expect(retry).toBeUndefined();
    expect(remove).toBeDefined();

    renderer.unmount();
  });

  it('unmounts the strip when there are no attachments (empty state is structural)', async () => {
    const renderer = await mount([]);
    expect(renderer.toJSON()).toBeNull();
    renderer.unmount();
  });
});

describe('AttachmentPreviewStrip — composer chip alignment', () => {
  it('left-pads the strip by the toolbar inset so the first chip lines up', async () => {
    const renderer = await mount([makeAttachment({})]);

    const scrollViews = nodesByType(renderer.root, 'ScrollView');
    expect(scrollViews).toHaveLength(1);
    // pl-3 matches the px-3 composer toolbar the strip sits above, so the first
    // thumbnail's left edge meets the mode/model chips' left edge.
    expect(scrollViews[0]?.props.contentContainerClassName).toBe('items-center pl-3');

    renderer.unmount();
  });

  it('leaves the chip surface spacing to the chips, not the strip', async () => {
    const renderer = await mount([makeAttachment({})]);

    const surfaces = chipSurfaces(renderer.root);
    expect(surfaces).toHaveLength(1);
    // The alignment lives on the strip's content container; the surface keeps
    // its own size classes and no horizontal padding.
    expect(surfaces[0]?.props.className).toBe(
      'overflow-hidden rounded-lg border border-border w-48'
    );
    expect(surfaces[0]?.props.style).toEqual({ height: 46 });
    expect(surfaces[0]?.props.className).not.toContain('pl-');

    renderer.unmount();
  });
});

describe('AttachmentPreviewStrip — tappable unsent chips', () => {
  it('opens the image viewer when an uploaded image chip is pressed', async () => {
    const renderer = await mount([
      makeAttachment({
        kind: 'image',
        filename: 'photo.png',
        localUri: 'file:///cache/photo.png',
        status: 'uploaded',
        progress: 1,
      }),
    ]);

    await pressBody(renderer.root);

    const viewers = nodesByType(renderer.root, 'ImageViewer');
    expect(viewers).toHaveLength(1);
    expect(viewers[0]?.props.visible).toBe(true);
    expect(viewers[0]?.props.uri).toBe('file:///cache/photo.png');
    expect(viewers[0]?.props.filename).toBe('photo.png');
    expect(viewers[0]?.props.onShare).toBeUndefined();
    expect(shareLocalFile).not.toHaveBeenCalled();
    expect(fileText).not.toHaveBeenCalled();
    expect(showActionSheetWithOptions).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('opens a markdown preview for an uploaded markdown chip', async () => {
    const renderer = await mount([markdownAttachment()]);

    await pressBody(renderer.root);

    expect(showActionSheetWithOptions).not.toHaveBeenCalled();
    expect(expoFileSystemMock.File).toHaveBeenCalledWith('file:///cache/notes.md');

    const markdown = nodesByType(renderer.root, 'MarkdownText');
    expect(markdown).toHaveLength(1);
    expect(markdown[0]?.props.value).toBe('# Hello');

    const headers = nodesByType(renderer.root, 'SheetHeader');
    expect(headers).toHaveLength(1);
    expect(headers[0]?.props.title).toBe('notes.md');

    expect(shareLocalFile).not.toHaveBeenCalled();
    expect(nodesByType(renderer.root, 'ImageViewer')).toHaveLength(0);
    expect(nodesByType(renderer.root, 'SelectableText')).toHaveLength(0);

    renderer.unmount();
  });

  it('shows the empty copy for an empty markdown file', async () => {
    fileText.mockResolvedValueOnce('');
    const renderer = await mount([markdownAttachment()]);

    await pressBody(renderer.root);

    expect(nodesByType(renderer.root, 'MarkdownText')).toHaveLength(0);
    const texts = nodesByType(renderer.root, 'Text');
    expect(texts.some(node => node.props.children === 'This file is empty.')).toBe(true);
    expect(shareLocalFile).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('toasts when a markdown file read throws', async () => {
    fileText.mockRejectedValueOnce(new Error('boom'));
    const renderer = await mount([markdownAttachment()]);

    await pressBody(renderer.root);

    expect(toast.error).toHaveBeenCalledWith('Failed to open file. Please try again.', undefined);
    expect(a11yMock.announceForA11y).toHaveBeenCalledWith('Failed to open file. Please try again.');
    expect(nodesByType(renderer.root, 'MarkdownText')).toHaveLength(0);

    renderer.unmount();
  });

  it('reads an over-budget file as a bounded prefix and shows the Truncated marker', async () => {
    // The chip's stored size drives the gate before anything decodes.
    expoFileSystemMock.readBytes.mockResolvedValue(new TextEncoder().encode('# Head'));
    const renderer = await mount([markdownAttachment({ size: 400_000 })]);

    await pressBody(renderer.root);

    // The bounded path never runs the whole-file read.
    expect(fileText).not.toHaveBeenCalled();
    expect(expoFileSystemMock.readBytes).toHaveBeenCalledTimes(1);
    expect(expoFileSystemMock.readBytes).toHaveBeenCalledWith(PREVIEW_READ_MAX_BYTES);

    const markdown = nodesByType(renderer.root, 'MarkdownText');
    expect(markdown).toHaveLength(1);
    expect(markdown[0]?.props.value).toBe('# Head');

    // The marker sits above the body, visible on the first paint: a 50k-char
    // preview never scrolls to a trailing notice.
    const texts = nodesByType(renderer.root, 'Text');
    expect(
      texts.some(
        node =>
          node.props.accessibilityLabel === 'Content truncated' &&
          node.props.children === 'Truncated'
      )
    ).toBe(true);

    // The handle closes, so the file's later delete is never blocked.
    expect(expoFileSystemMock.handle.close).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('previews a multi-byte file whole while its bytes stay under the read budget', async () => {
    // 40k CJK characters are 120k UTF-8 bytes: more bytes than the character
    // cap, fewer characters, so the file reads whole and nothing is marked.
    const text = '文'.repeat(40_000);
    fileText.mockResolvedValueOnce(text);
    const renderer = await mount([markdownAttachment({ size: 120_000 })]);

    await pressBody(renderer.root);

    expect(expoFileSystemMock.readBytes).not.toHaveBeenCalled();
    const markdown = nodesByType(renderer.root, 'MarkdownText');
    expect(markdown).toHaveLength(1);
    expect(markdown[0]?.props.value).toBe(text);
    const texts = nodesByType(renderer.root, 'Text');
    expect(texts.some(node => node.props.accessibilityLabel === 'Content truncated')).toBe(false);

    renderer.unmount();
  });

  it('falls back to the file size for a restored chip whose stored size is 0', async () => {
    expoFileSystemMock.previewBehavior.size = 400_000;
    expoFileSystemMock.readBytes.mockResolvedValue(new TextEncoder().encode('# Head'));
    const renderer = await mount([markdownAttachment({ size: 0 })]);

    await pressBody(renderer.root);

    expect(fileText).not.toHaveBeenCalled();
    expect(expoFileSystemMock.readBytes).toHaveBeenCalledTimes(1);
    expect(expoFileSystemMock.readBytes).toHaveBeenCalledWith(PREVIEW_READ_MAX_BYTES);

    renderer.unmount();
  });

  it('ignores a second tap while the first preview read is in flight', async () => {
    // Hold the first read's promise so a second tap lands while it is pending.
    const read = Promise.withResolvers<string>();
    fileText.mockReturnValueOnce(read.promise);
    const renderer = await mount([markdownAttachment()]);

    await pressBody(renderer.root);
    // A second tap while the read is pending starts nothing.
    await pressBody(renderer.root);

    read.resolve('# Hello');
    await act(async () => {
      await Promise.resolve();
    });

    expect(fileText).toHaveBeenCalledTimes(1);
    expect(nodesByType(renderer.root, 'MarkdownText')).toHaveLength(1);

    renderer.unmount();
  });

  it('offers the native preview beside the text and share choices for a pdf chip', async () => {
    const renderer = await mount([makeAttachment({})]);

    await pressBody(renderer.root);

    expect(showActionSheetWithOptions).toHaveBeenCalledTimes(1);
    expect(showActionSheetWithOptions).toHaveBeenCalledWith(
      {
        options: ['Preview doc.pdf', 'Open as text', 'Open in external app', 'Cancel'],
        cancelButtonIndex: 3,
        autoFocus: true,
        useModal: true,
        containerStyle: expect.objectContaining({ paddingBottom: 0 }),
        textStyle: expect.anything(),
        titleTextStyle: expect.anything(),
        messageTextStyle: expect.anything(),
        destructiveColor: expect.anything(),
      },
      expect.any(Function)
    );
    expect(shareLocalFile).not.toHaveBeenCalled();
    expect(nodesByType(renderer.root, 'ImageViewer')).toHaveLength(0);
    expect(nodesByType(renderer.root, 'MarkdownText')).toHaveLength(0);
    expect(nodesByType(renderer.root, 'SelectableText')).toHaveLength(0);

    renderer.unmount();
  });

  it('keeps only text and share for a chip whose type has no document preview', async () => {
    const renderer = await mount([
      makeAttachment({
        filename: 'bundle.zip',
        extension: 'bin',
        mimeType: 'application/octet-stream',
      }),
    ]);

    await pressBody(renderer.root);

    expect(latestSheetOptions()).toEqual(['Open as text', 'Open in external app', 'Cancel']);

    renderer.unmount();
  });

  it('opens a pdf through the platform preview with the chip MIME', async () => {
    const renderer = await mount([makeAttachment({})]);

    await chooseSheetOptionByLabel(renderer.root, 'Preview doc.pdf');

    const presented = expoFileSystemMock.instances.find(
      instance => instance.uri === 'file:///cache/doc.pdf'
    );
    expect(presented?.canPreview).toHaveBeenCalledWith({ mimeType: 'application/pdf' });
    expect(presented?.preview).toHaveBeenCalledWith({
      mimeType: 'application/pdf',
      title: 'doc.pdf',
    });
    expect(presented?.delete).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('toasts "Preview unavailable" and keeps the chip file when no viewer handles the document', async () => {
    expoFileSystemMock.previewBehavior.canPreview = false;
    const renderer = await mount([makeAttachment({})]);

    await chooseSheetOptionByLabel(renderer.root, 'Preview doc.pdf');

    expect(toast.error).toHaveBeenCalledWith('Preview unavailable', undefined);
    expect(a11yMock.announceForA11y).toHaveBeenCalledWith('Preview unavailable');
    const presented = expoFileSystemMock.instances.find(
      instance => instance.uri === 'file:///cache/doc.pdf'
    );
    expect(presented?.preview).not.toHaveBeenCalled();
    expect(presented?.delete).not.toHaveBeenCalled();

    vi.mocked(showActionSheetWithOptions).mockClear();
    await pressBody(renderer.root);
    expect(latestSheetOptions()).toEqual(['Open as text', 'Open in external app', 'Cancel']);

    renderer.unmount();
  });

  it('toasts the opening failure when the viewer rejects the presentation', async () => {
    expoFileSystemMock.previewBehavior.previewError = new Error('boom');
    const renderer = await mount([makeAttachment({})]);

    await chooseSheetOptionByLabel(renderer.root, 'Preview doc.pdf');

    expect(toast.error).toHaveBeenCalledWith('Failed to open file. Please try again.', undefined);
    expect(a11yMock.announceForA11y).toHaveBeenCalledWith('Failed to open file. Please try again.');

    renderer.unmount();
  });

  it('opens a text preview when Open as text is chosen', async () => {
    const renderer = await mount([makeAttachment({})]);

    await chooseSheetOptionByLabel(renderer.root, 'Open as text');

    const selectable = nodesByType(renderer.root, 'SelectableText');
    expect(selectable).toHaveLength(1);
    expect(selectable[0]?.props.children).toBe('# Hello');
    expect(shareLocalFile).not.toHaveBeenCalled();
    expect(nodesByType(renderer.root, 'MarkdownText')).toHaveLength(0);

    renderer.unmount();
  });

  it('shares the file when Open in external app is chosen', async () => {
    const renderer = await mount([makeAttachment({})]);

    await chooseSheetOptionByLabel(renderer.root, 'Open in external app');

    expect(shareLocalFile).toHaveBeenCalledTimes(1);
    expect(shareLocalFile).toHaveBeenCalledWith('file:///cache/doc.pdf', {
      mimeType: 'application/pdf',
    });
    expect(nodesByType(renderer.root, 'SelectableText')).toHaveLength(0);
    expect(nodesByType(renderer.root, 'MarkdownText')).toHaveLength(0);

    renderer.unmount();
  });

  it('does nothing when Cancel is chosen', async () => {
    const renderer = await mount([makeAttachment({})]);

    await chooseSheetOptionByLabel(renderer.root, 'Cancel');

    expect(shareLocalFile).not.toHaveBeenCalled();
    expect(nodesByType(renderer.root, 'SelectableText')).toHaveLength(0);
    expect(nodesByType(renderer.root, 'MarkdownText')).toHaveLength(0);
    expect(nodesByType(renderer.root, 'ImageViewer')).toHaveLength(0);

    renderer.unmount();
  });

  it('keeps Retry and Remove working for a retryable error chip', async () => {
    const onRetry = vi.fn<() => void>();
    const onRemove = vi.fn<() => void>();
    const renderer = await mount(
      [makeAttachment({ status: 'error', terminal: false, progress: null })],
      { onRetry, onRemove }
    );

    const retry = pressableByLabel(renderer.root, 'Retry uploading doc.pdf');
    const remove = pressableByLabel(renderer.root, 'Remove attachment doc.pdf');
    if (!retry || !remove) {
      throw new Error('Retry and Remove buttons must both render for a retryable chip');
    }
    await act(async () => {
      await Promise.resolve();
      (retry.props.onPress as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(shareLocalFile).not.toHaveBeenCalled();
    expect(showActionSheetWithOptions).not.toHaveBeenCalled();
    expect(nodesByType(renderer.root, 'ImageViewer')).toHaveLength(0);

    await act(async () => {
      await Promise.resolve();
      (remove.props.onPress as () => void)();
    });
    expect(onRemove).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('opens the action sheet for a non-retryable error document chip', async () => {
    const renderer = await mount([
      makeAttachment({ status: 'error', terminal: true, progress: null }),
    ]);

    const remove = pressableByLabel(renderer.root, 'Remove attachment doc.pdf');
    expect(remove).toBeDefined();

    const body = chipBody(renderer.root);
    expect(body.type).toBe('Pressable');
    expect(body.props.accessible).toBe(true);

    await pressBody(renderer.root);
    expect(showActionSheetWithOptions).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('toasts the typed share failure', async () => {
    const renderer = await mount([makeAttachment({})]);

    vi.mocked(shareLocalFile).mockRejectedValueOnce(new Error('network down'));
    vi.mocked(getShareFailureKind).mockReturnValueOnce('retry');

    await chooseSheetOptionByLabel(renderer.root, 'Open in external app');

    expect(toast.error).toHaveBeenCalledWith('Failed to share file. Please try again.', undefined);
    expect(a11yMock.announceForA11y).toHaveBeenCalledWith(
      'Failed to share file. Please try again.'
    );

    renderer.unmount();
  });

  it('toasts when sharing is unavailable on the device', async () => {
    const renderer = await mount([makeAttachment({})]);

    vi.mocked(shareLocalFile).mockRejectedValueOnce(new Error('boom'));
    vi.mocked(getShareFailureKind).mockReturnValueOnce('sharing-unavailable');

    await chooseSheetOptionByLabel(renderer.root, 'Open in external app');

    expect(toast.error).toHaveBeenCalledWith(
      'File sharing is not available on this device.',
      undefined
    );
    expect(a11yMock.announceForA11y).toHaveBeenCalledWith(
      'File sharing is not available on this device.'
    );

    renderer.unmount();
  });

  it('toasts that the file is gone when the server says the document is unavailable', async () => {
    const renderer = await mount([makeAttachment({})]);

    vi.mocked(shareLocalFile).mockRejectedValueOnce(new Error('boom'));
    vi.mocked(getShareFailureKind).mockReturnValueOnce('file-unavailable');

    await chooseSheetOptionByLabel(renderer.root, 'Open in external app');

    expect(toast.error).toHaveBeenCalledWith(
      'This file is no longer available to download',
      undefined
    );
    expect(a11yMock.announceForA11y).toHaveBeenCalledWith(
      'This file is no longer available to download'
    );

    renderer.unmount();
  });

  it('toasts a generic share failure', async () => {
    const renderer = await mount([makeAttachment({})]);

    vi.mocked(shareLocalFile).mockRejectedValueOnce(new Error('boom'));

    await chooseSheetOptionByLabel(renderer.root, 'Open in external app');

    expect(toast.error).toHaveBeenCalledWith('Share failed', undefined);
    expect(a11yMock.announceForA11y).toHaveBeenCalledWith('Share failed');

    renderer.unmount();
  });

  it('toasts when Open as text read throws', async () => {
    fileText.mockRejectedValueOnce(new Error('boom'));
    const renderer = await mount([makeAttachment({})]);

    await chooseSheetOptionByLabel(renderer.root, 'Open as text');

    expect(toast.error).toHaveBeenCalledWith('Failed to open file. Please try again.', undefined);
    expect(a11yMock.announceForA11y).toHaveBeenCalledWith('Failed to open file. Please try again.');
    expect(nodesByType(renderer.root, 'SelectableText')).toHaveLength(0);

    renderer.unmount();
  });
});

describe('AttachmentPreviewStrip — text preview sheet surface', () => {
  async function openMarkdownPreview(): Promise<TestRenderer.ReactTestRenderer> {
    const renderer = await mount([markdownAttachment()]);
    await pressBody(renderer.root);
    return renderer;
  }

  it('renders the native full-window sheet on iOS', async () => {
    const renderer = await openMarkdownPreview();

    const sheets = nodesByType(renderer.root, 'BottomSheet');
    expect(sheets).toHaveLength(1);
    expect(sheets[0]?.props.snapPoints).toEqual(['100%']);
    expect(sheets[0]?.props.handleComponent).toBeNull();
    expect(sheets[0]?.props.index).toBe(0);
    const surface = findByTestID(renderer.root, 'session-page-sheet-surface');
    expect(surface).toHaveLength(1);
    // iOS presents the sheet below the status bar, so the surface pads nothing.
    expect(surface[0]?.props.style).toEqual({ paddingTop: 0 });

    renderer.unmount();
  });

  it('centers an empty preview outside the content scroller', async () => {
    fileText.mockResolvedValueOnce('');
    const renderer = await openMarkdownPreview();
    const sheet = nodesByType(renderer.root, 'BottomSheet')[0];
    if (!sheet) {
      throw new Error('BottomSheet not found');
    }
    expect(nodesByType(sheet, 'CenteredState')).toHaveLength(1);
    expect(nodesByType(sheet, 'ScrollView')).toHaveLength(0);
    expect(nodesByType(sheet, 'SheetHeader')).toHaveLength(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('sizes the preview ScrollView to fill the sheet surface with flex-1', async () => {
    const renderer = await openMarkdownPreview();

    const previewScrollView = nodesByType(renderer.root, 'ScrollView').find(
      node => node.props.contentContainerClassName === 'gap-6 px-4 pt-3 pb-6'
    );
    expect(previewScrollView?.props.className).toBe('flex-1');

    renderer.unmount();
  });

  it('renders an opaque full-window sheet padded by the top inset on Android', async () => {
    reactNativeMock.Platform.OS = 'android';
    safeAreaMock.useSafeAreaInsets.mockReturnValue({ top: 24, bottom: 34 });

    const renderer = await openMarkdownPreview();

    const sheets = nodesByType(renderer.root, 'BottomSheet');
    expect(sheets).toHaveLength(1);
    expect(sheets[0]?.props.snapPoints).toEqual(['100%']);
    expect(sheets[0]?.props.index).toBe(0);

    const surface = findByTestID(renderer.root, 'session-page-sheet-surface');
    expect(surface).toHaveLength(1);
    // flex-1 fills the window; the padding clears the system status bar.
    expect(surface[0]?.props.className).toContain('flex-1');
    expect(surface[0]?.props.style).toEqual({ paddingTop: 24 });

    // The insets.bottom spacer clears the Android navigation bar.
    const spacers = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'View' &&
        (node.props.style as { height?: number } | undefined)?.height === 34 &&
        node.props.className === 'bg-background'
    );
    expect(spacers).toHaveLength(1);

    renderer.unmount();
  });

  it('closes the preview when the sheet is dismissed', async () => {
    reactNativeMock.Platform.OS = 'android';
    const renderer = await openMarkdownPreview();

    const sheet = nodesByType(renderer.root, 'BottomSheet')[0];
    if (!sheet) {
      throw new Error('BottomSheet not found');
    }
    await act(async () => {
      await Promise.resolve();
      (sheet.props.onClose as () => void)();
    });

    expect(nodesByType(renderer.root, 'BottomSheet')).toHaveLength(0);

    renderer.unmount();
  });

  it('closes the preview when Done is pressed', async () => {
    const renderer = await openMarkdownPreview();

    const header = nodesByType(renderer.root, 'SheetHeader')[0];
    expect(header?.props.titleEllipsis).toBe('middle');
    if (!header) {
      throw new Error('SheetHeader not found');
    }
    await act(async () => {
      await Promise.resolve();
      (header.props.onDone as () => void)();
    });

    expect(nodesByType(renderer.root, 'BottomSheet')).toHaveLength(0);

    renderer.unmount();
  });
});

describe('AttachmentPreviewStrip — thumbnail decode fallback', () => {
  it('shows the AlertCircle fallback while the upload spinner still renders', async () => {
    const renderer = await mount([
      makeAttachment({
        kind: 'image',
        filename: 'photo.png',
        status: 'uploading',
        progress: null,
      }),
    ]);

    const images = nodesByType(renderer.root, 'Image');
    expect(images).toHaveLength(1);
    expect(nodesByType(renderer.root, 'ActivityIndicator')).toHaveLength(1);

    const image = images[0];
    if (!image) {
      throw new Error('thumbnail Image missing');
    }
    await act(async () => {
      await Promise.resolve();
      (image.props.onError as () => void)();
    });

    expect(nodesByType(renderer.root, 'Image')).toHaveLength(0);
    expect(nodesByType(renderer.root, 'AlertCircle')).toHaveLength(1);
    // The upload overlay is driven by status alone and stays unchanged.
    expect(nodesByType(renderer.root, 'ActivityIndicator')).toHaveLength(1);

    renderer.unmount();
  });

  it('shows the AlertCircle fallback with no spinner for an uploaded image', async () => {
    const renderer = await mount([
      makeAttachment({
        kind: 'image',
        filename: 'photo.png',
        status: 'uploaded',
        progress: 1,
      }),
    ]);

    const images = nodesByType(renderer.root, 'Image');
    expect(images).toHaveLength(1);
    expect(nodesByType(renderer.root, 'ActivityIndicator')).toHaveLength(0);

    const image = images[0];
    if (!image) {
      throw new Error('thumbnail Image missing');
    }
    await act(async () => {
      await Promise.resolve();
      (image.props.onError as () => void)();
    });

    expect(nodesByType(renderer.root, 'Image')).toHaveLength(0);
    expect(nodesByType(renderer.root, 'AlertCircle')).toHaveLength(1);
    expect(nodesByType(renderer.root, 'ActivityIndicator')).toHaveLength(0);

    renderer.unmount();
  });
});

describe('dragTargetIndex', () => {
  const UNIFORM = [192, 192, 192];

  it('stays put below the midpoint crossing', () => {
    expect(dragTargetIndex(0, UNIFORM, 0)).toBe(0);
    expect(dragTargetIndex(0, UNIFORM, 199)).toBe(0);
  });

  it('crosses one slot at the midpoint and clamps at the end', () => {
    expect(dragTargetIndex(0, UNIFORM, 200)).toBe(1);
    expect(dragTargetIndex(0, UNIFORM, 400)).toBe(2);
    expect(dragTargetIndex(0, UNIFORM, 9999)).toBe(2);
  });

  it('moves left symmetrically', () => {
    expect(dragTargetIndex(2, UNIFORM, -200)).toBe(1);
    expect(dragTargetIndex(2, UNIFORM, -400)).toBe(0);
    expect(dragTargetIndex(2, UNIFORM, -9999)).toBe(0);
  });

  it('uses each chip width for mixed image/document rows', () => {
    // image (80) then documents (192). Crossing 0 -> 1 needs 80/2 + 8 + 192/2 = 144.
    expect(dragTargetIndex(0, [80, 192, 192], 143)).toBe(0);
    expect(dragTargetIndex(0, [80, 192, 192], 144)).toBe(1);
    // Crossing 1 -> 0 back needs 192/2 + 8 + 80/2 = 144.
    expect(dragTargetIndex(1, [80, 192, 192], -143)).toBe(1);
    expect(dragTargetIndex(1, [80, 192, 192], -144)).toBe(0);
  });
});

describe('AttachmentPreviewStrip — accessible move actions', () => {
  it('offers Move left/right actions on each chip body and dispatches them', async () => {
    const onMove = vi.fn<(id: string, direction: 'left' | 'right') => void>();
    const renderer = await mount(
      [
        makeAttachment({ id: 'a1', filename: 'a.pdf' }),
        makeAttachment({ id: 'a2', filename: 'b.pdf' }),
        makeAttachment({ id: 'a3', filename: 'c.pdf' }),
      ],
      { onMove }
    );

    const bodies = chipBodies(renderer.root);
    expect(bodies).toHaveLength(3);

    // First chip: only Move right (no slot to the left).
    expect(bodies[0]?.props.accessibilityActions).toEqual([
      { name: 'moveRight', label: 'Move a.pdf right' },
    ]);
    // Last chip: only Move left.
    expect(bodies[2]?.props.accessibilityActions).toEqual([
      { name: 'moveLeft', label: 'Move c.pdf left' },
    ]);
    // Middle chip: both directions.
    expect(bodies[1]?.props.accessibilityActions).toEqual([
      { name: 'moveLeft', label: 'Move b.pdf left' },
      { name: 'moveRight', label: 'Move b.pdf right' },
    ]);

    const firstBody = bodies[0];
    if (!firstBody) {
      throw new Error('first chip body missing');
    }
    await act(async () => {
      await Promise.resolve();
      (
        firstBody.props.onAccessibilityAction as (event: {
          nativeEvent: { actionName: string };
        }) => void
      )({ nativeEvent: { actionName: 'moveRight' } });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onMove).toHaveBeenCalledWith('a1', 'right');
    expect(a11yMock.requestA11yFocus).toHaveBeenCalledTimes(1);

    const middleBody = bodies[1];
    if (!middleBody) {
      throw new Error('middle chip body missing');
    }
    await act(async () => {
      await Promise.resolve();
      (
        middleBody.props.onAccessibilityAction as (event: {
          nativeEvent: { actionName: string };
        }) => void
      )({ nativeEvent: { actionName: 'moveLeft' } });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onMove).toHaveBeenLastCalledWith('a2', 'left');
    expect(a11yMock.requestA11yFocus).toHaveBeenCalledTimes(2);

    renderer.unmount();
  });

  it('offers no move actions on a single chip', async () => {
    const renderer = await mount([makeAttachment({})]);
    const body = chipBody(renderer.root);
    expect(body.props.accessibilityActions).toBeUndefined();
    renderer.unmount();
  });
});

describe('AttachmentPreviewStrip — drag reorder', () => {
  function measureChips(renderer: Renderer, width: number): void {
    for (const node of layoutNodes(renderer.root)) {
      (node.props.onLayout as (event: { nativeEvent: { layout: { width: number } } }) => void)({
        nativeEvent: { layout: { width } },
      });
    }
  }

  it('reorders by drag once the finger crosses the neighbor midpoint', async () => {
    const onReorder = vi.fn<(fromIndex: number, toIndex: number) => void>();
    const renderer = await mount(
      [
        makeAttachment({ id: 'a1', filename: 'a.pdf' }),
        makeAttachment({ id: 'a2', filename: 'b.pdf' }),
        makeAttachment({ id: 'a3', filename: 'c.pdf' }),
      ],
      { onReorder }
    );

    // Every document chip measures 192pt wide (w-48).
    measureChips(renderer, 192);

    const firstGesture = gestureHandlerMock.gestures[0];
    if (!firstGesture) {
      throw new Error('first chip gesture not registered');
    }
    await act(async () => {
      await Promise.resolve();
      firstGesture.onStart?.({ translationX: 0 });
      firstGesture.onEnd?.({ translationX: 200 });
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(onReorder).toHaveBeenCalledTimes(1);
    expect(onReorder).toHaveBeenCalledWith(0, 1);
    expect(a11yMock.requestA11yFocus).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('does not reorder when the drag stays under the midpoint', async () => {
    const onReorder = vi.fn<(fromIndex: number, toIndex: number) => void>();
    const renderer = await mount(
      [
        makeAttachment({ id: 'a1', filename: 'a.pdf' }),
        makeAttachment({ id: 'a2', filename: 'b.pdf' }),
      ],
      { onReorder }
    );
    measureChips(renderer, 192);

    const firstGesture = gestureHandlerMock.gestures[0];
    if (!firstGesture) {
      throw new Error('first chip gesture not registered');
    }
    await act(async () => {
      await Promise.resolve();
      firstGesture.onStart?.({ translationX: 0 });
      firstGesture.onEnd?.({ translationX: 100 });
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(onReorder).not.toHaveBeenCalled();
    expect(a11yMock.requestA11yFocus).not.toHaveBeenCalled();

    renderer.unmount();
  });
});

describe('AttachmentPreviewStrip — control hit targets', () => {
  // The Remove control renders a 28 dp visible badge (h-8 at native rem 14) and
  // reaches the platform minimum through its hitSlop. This catches a revert to
  // the old fixed 8pt slop, which leaves Android at 44dp instead of 48dp.
  function removeHitSlop(root: TestRenderer.ReactTestInstance): {
    top: number;
    bottom: number;
    left: number;
    right: number;
  } {
    const remove = pressableByLabel(root, 'Remove attachment doc.pdf');
    if (!remove) {
      throw new Error('Remove button missing');
    }
    return remove.props.hitSlop as {
      top: number;
      bottom: number;
      left: number;
      right: number;
    };
  }

  it('keeps the Remove target at the 44pt minimum on iOS', async () => {
    const renderer = await mount([makeAttachment({})]);

    const hitSlop = removeHitSlop(renderer.root);
    expect(28 + hitSlop.top + hitSlop.bottom).toBeGreaterThanOrEqual(44);
    expect(28 + hitSlop.left + hitSlop.right).toBeGreaterThanOrEqual(44);

    renderer.unmount();
  });

  it('gives the document chip body a 44 dp frame, because the surface clips slop', async () => {
    const renderer = await mount([makeAttachment({})]);
    const surface = chipSurfaces(renderer.root)[0];

    // 46 px of surface minus the 1 dp border on each side is the body's 44 dp.
    expect(surface?.props.style).toEqual({ height: 46 });
    expect(chipBody(renderer.root).props.hitSlop).toBeUndefined();

    renderer.unmount();
  });

  it('keeps the Remove target at the 48dp minimum on Android', async () => {
    reactNativeMock.Platform.OS = 'android';
    const renderer = await mount([makeAttachment({})]);

    const hitSlop = removeHitSlop(renderer.root);
    expect(28 + hitSlop.top + hitSlop.bottom).toBeGreaterThanOrEqual(48);
    expect(28 + hitSlop.left + hitSlop.right).toBeGreaterThanOrEqual(48);

    renderer.unmount();
  });

  // NativeWind's rem is 14, so one spacing unit is 3.5 dp.
  const DP_PER_SPACING_UNIT = 3.5;

  /** Resolved dp of one side's inset class, `px-*` counting for both sides. */
  function sideDp(className: unknown, side: 'start' | 'end'): number {
    const text = String(className);
    const logical = new RegExp(
      `(?:^|\\s)${side === 'start' ? 'ps' : 'pe'}-(\\d+(?:\\.\\d+)?)(?=\\s|$)`
    );
    const match = logical.exec(text) ?? /(?:^|\s)px-(\d+(?:\.\d+)?)(?=\s|$)/.exec(text);
    return match ? Number(match[1]) * DP_PER_SPACING_UNIT : 0;
  }

  /** The document chip's filename Text. */
  function filenameText(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
    return root.find(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Text' &&
        node.props.children === 'a-rather-long-document.pdf'
    );
  }

  /** The document chip's filename column: the filename Text's parent. */
  function fileColumn(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
    const column = filenameText(root).parent;
    if (!column || !String(column.props.className).includes('flex-1')) {
      throw new Error('file column missing');
    }
    return column;
  }

  /** The row around the icon and the filename column. */
  function fileRow(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
    const row = fileColumn(root).parent;
    if (!row || !String(row.props.className).includes('flex-row')) {
      throw new Error('file row missing');
    }
    return row;
  }

  function removeBadgeRow(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
    return root.find(
      node =>
        typeof node.type === 'string' &&
        String(node.props.className).includes('items-end justify-center')
    );
  }

  /** The chip's inset reserves, and the end inset of the Remove badge row. */
  async function chipReserves(status: 'uploaded' | 'error'): Promise<{
    badgeEndDp: number;
    columnEndDp: number;
    rowEndDp: number;
    rowStartDp: number;
  }> {
    reactNativeMock.Platform.OS = 'android';
    const attachment = makeAttachment({
      filename: 'a-rather-long-document.pdf',
      status,
      // Only an explicit `terminal: false` failure offers Retry.
      terminal: status === 'error' ? false : undefined,
      progress: null,
    });
    const renderer = await mount([attachment]);
    const badgeEndDp = sideDp(removeBadgeRow(renderer.root).props.className, 'end');
    const result = {
      badgeEndDp,
      columnEndDp: sideDp(fileColumn(renderer.root).props.className, 'end'),
      rowEndDp: sideDp(fileRow(renderer.root).props.className, 'end'),
      rowStartDp: sideDp(fileRow(renderer.root).props.className, 'start'),
    };
    renderer.unmount();
    return result;
  }

  it('keeps the text column clear of the Remove badge box', async () => {
    const { badgeEndDp, columnEndDp, rowEndDp, rowStartDp } = await chipReserves('uploaded');

    // The badge box starts `badgeEndDp` from the chip's end plus its own
    // 28 dp, and the text ends after the row inset and the column inset. A
    // shrunken row inset fails here even though the column reserve holds.
    expect(rowEndDp + columnEndDp).toBeGreaterThanOrEqual(28 + badgeEndDp);
    // The reserve stays on the column, so the row keeps equal opposite insets.
    expect(rowStartDp).toBe(rowEndDp);
  });

  it('keeps the text column clear of the badge on a chip that also offers Retry', async () => {
    const { badgeEndDp, columnEndDp, rowEndDp, rowStartDp } = await chipReserves('error');

    expect(rowEndDp + columnEndDp).toBeGreaterThanOrEqual(28 + badgeEndDp);
    // Retry's badge is 24.5 dp inside a `p-1` inset, so its box is 28 dp.
    expect(rowStartDp).toBeGreaterThanOrEqual(28);
  });

  it('truncates the filename in the middle so the file type stays readable', async () => {
    reactNativeMock.Platform.OS = 'android';
    const renderer = await mount([
      makeAttachment({ filename: 'a-rather-long-document.pdf', status: 'uploaded', progress: 1 }),
    ]);

    // Android applies an ellipsis mode only to a single-line Text. A tail
    // ellipsis would drop "document.pdf" and leave two files of one type
    // looking alike.
    expect(filenameText(renderer.root).props.numberOfLines).toBe(1);
    expect(filenameText(renderer.root).props.ellipsizeMode).toBe('middle');

    renderer.unmount();
  });
});

describe('AttachmentPreviewStrip — chip render stability', () => {
  it("keeps an unchanged chip's pan gesture across another chip's upload tick", async () => {
    const first = makeAttachment({ id: 'a1', filename: 'a.pdf' });
    // The strip re-renders for this chip's upload progress; the upload hook
    // replaces only the changed chip's object, so the other two keep identity.
    const uploading = makeAttachment({
      id: 'a2',
      filename: 'b.pdf',
      status: 'uploading',
      progress: 0.3,
    });
    const third = makeAttachment({ id: 'a3', filename: 'c.pdf' });
    const renderer = await mount([first, uploading, third]);
    // The gesture mock records one entry per `Gesture.Pan()` call, i.e. one per
    // gesture build.
    expect(gestureHandlerMock.gestures).toHaveLength(3);
    const mounted = [...gestureHandlerMock.gestures];

    await act(async () => {
      await Promise.resolve();
      renderer.update(stripElement([first, { ...uploading, progress: 0.6 }, third]));
    });

    // No chip rebuilds its gesture for a progress tick: before the memoized
    // chip and gesture, one tick rebuilt all three.
    expect(gestureHandlerMock.gestures).toHaveLength(3);
    // Every chip keeps the gesture object it mounted with, so no gesture
    // detector was handed a new prop either.
    expect(gestureHandlerMock.gestures).toEqual(mounted);
    // The tick still reached its own chip: its progress is the new value.
    const uploadingChip = chipBodies(renderer.root)[1];
    if (!uploadingChip) {
      throw new Error('the uploading chip was not rendered');
    }
    expect(uploadingChip.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 60 });

    renderer.unmount();
  });

  it('subscribes only the affected chip to live progress ticks in the store', async () => {
    const store = createAttachmentProgressStore(5);
    const first = makeAttachment({ id: 'a1', filename: 'a.pdf' });
    const uploading = makeAttachment({
      id: 'a2',
      filename: 'b.pdf',
      status: 'uploading',
      progress: 0,
    });
    const third = makeAttachment({ id: 'a3', filename: 'c.pdf' });
    const element = createElement(AttachmentPreviewStrip, {
      attachments: [first, uploading, third],
      progressStore: store,
      onRemove: () => undefined,
      onRetry: () => undefined,
      onMove: () => undefined,
      onReorder: () => undefined,
    });
    const renderer = await (async () => {
      const ref: { current?: Renderer } = {};
      await act(async () => {
        await Promise.resolve();
        ref.current = TestRenderer.create(element);
      });
      if (!ref.current) {
        throw new Error('renderer was not created');
      }
      return ref.current;
    })();
    vi.mocked(describeAttachmentChip).mockClear();

    await act(() => {
      store.publish('a2', 0.42);
    });

    // Only the chip whose id was published renders and re-reads its progress.
    expect(vi.mocked(describeAttachmentChip)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(describeAttachmentChip).mock.calls[0]?.[0]).toMatchObject({
      filename: 'b.pdf',
      progress: 0.42,
    });
    expect(chipBodies(renderer.root)[1]?.props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 42,
    });

    // A terminal indeterminate snapshot removes the determinate value and marks
    // the same chip busy without rendering its siblings.
    vi.mocked(describeAttachmentChip).mockClear();
    await act(() => {
      store.publish('a2', null);
    });
    expect(vi.mocked(describeAttachmentChip)).toHaveBeenCalledTimes(1);
    expect(chipBodies(renderer.root)[1]?.props.accessibilityValue).toBeUndefined();
    expect(chipBodies(renderer.root)[1]?.props.accessibilityState).toEqual({ busy: true });

    renderer.unmount();
  });

  it('dispatches a chip control to the render-current handler while the chip stays memoized out', async () => {
    const first = vi.fn<() => void>();
    const second = vi.fn<() => void>();
    // The same attachment object on both renders: every chip prop is unchanged,
    // so `memo` skips the chip's render body and only the caller's control is
    // new — the case a chip that re-read its controls would miss.
    const attachment = makeAttachment({ status: 'error', terminal: false, progress: null });
    const renderer = await mount([attachment], { onRetry: first });
    const rendersBefore = vi.mocked(describeAttachmentChip).mock.calls.length;

    await act(async () => {
      await Promise.resolve();
      renderer.update(stripElement([attachment], { onRetry: second }));
    });

    // The chip body did not run again, so the control it dispatches through is
    // the strip's stable dispatcher reading the current handler, not a prop it
    // captured at mount.
    expect(vi.mocked(describeAttachmentChip).mock.calls.length).toBe(rendersBefore);

    const retry = pressableByLabel(renderer.root, 'Retry uploading doc.pdf');
    if (!retry) {
      throw new Error('Retry button missing');
    }
    await act(async () => {
      await Promise.resolve();
      (retry.props.onPress as () => void)();
    });

    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();

    renderer.unmount();
  });
});
