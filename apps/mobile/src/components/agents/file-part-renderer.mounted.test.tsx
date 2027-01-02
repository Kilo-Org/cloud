/* eslint-disable max-lines -- cohesive mounted suite: all FilePart tap/preview/share states share one harness */
import { type FilePart, type NativeSessionState } from '@kilocode/cloud-agent-sdk';
import { readNativeConversation } from '@kilocode/cloud-agent-sdk/native-conversation-source';
import { kilo2AssetKey } from '@kilocode/cloud-agent-sdk/kilo2-source-messages';
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ShareRemoteFileModule from '@/lib/share-remote-file';
import type * as UrlAuthority from '@/lib/url-authority';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { announceForA11y } from '@/lib/a11y/announce';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { __resetDocumentPreviewCacheForTests } from '@/lib/document-preview';
import { __writeDataUrlToCacheForTests, FilePartRenderer } from './file-part-renderer';
import {
  __resetFilePartCacheForTests,
  cacheFilePart,
  clearFilePartCache,
  overwriteFilePartCacheEntry,
} from './file-part-cache';
import { __resetFilePartUrlResolverForTests } from './file-part-url-resolver';
import { UntrustedTranscriptContext } from './untrusted-transcript-context';

const R2_URL = `https://${['e115', 'e769', 'bcdd', '4c3d', '66af', '59d3', '332c', 'b394'].join(
  ''
)}.r2.cloudflarestorage.com`;

type FileInstance = {
  uri: string;
  write: (content: string, options?: { encoding?: string }) => Promise<void>;
  writeSync: (content: string, options?: { encoding?: string }) => void;
  text: ReturnType<typeof vi.fn>;
  canPreview: ReturnType<typeof vi.fn>;
  preview: ReturnType<typeof vi.fn>;
  copy: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  filename?: string;
};

const fileInstances: FileInstance[] = [];

const expoFileSystemMock = vi.hoisted(() => {
  const directoryCreate = vi.fn();
  const directoryDelete = vi.fn();
  const fileText = vi.fn();
  // The native preview flow: a test switches the verdict per case.
  const previewBehavior = {
    canPreview: true,
    previewError: null as Error | null,
    exists: true,
  };
  const Directory = vi.fn(function DirectoryMock(_base: unknown, name: string) {
    return {
      name,
      create: directoryCreate,
      exists: true,
      list: () => [],
      delete: directoryDelete,
    };
  });
  const File = vi.fn(function FileMock(directoryOrUri: unknown, filename?: string) {
    const instance = {
      uri:
        typeof directoryOrUri === 'string'
          ? directoryOrUri
          : `file:///cache/session-file-parts/${filename}`,
      get exists() {
        return previewBehavior.exists;
      },
      get extension() {
        const dot = instance.uri.lastIndexOf('.');
        return dot === -1 ? '' : instance.uri.slice(dot);
      },
      write: vi.fn().mockResolvedValue(undefined),
      writeSync: vi.fn(),
      text: fileText,
      canPreview: vi.fn(() => Promise.resolve(previewBehavior.canPreview)),
      preview: vi.fn(() =>
        previewBehavior.previewError !== null
          ? Promise.reject(previewBehavior.previewError)
          : Promise.resolve()
      ),
      copy: vi.fn(() => Promise.resolve()),
      delete: vi.fn(),
      filename,
    };
    fileInstances.push(instance);
    return instance;
  });
  return {
    Directory,
    File,
    Paths: { cache: 'file:///cache' },
    directoryCreate,
    directoryDelete,
    fileText,
    previewBehavior,
  };
});

vi.mock('expo-file-system', () => ({
  Directory: expoFileSystemMock.Directory,
  File: expoFileSystemMock.File,
  Paths: expoFileSystemMock.Paths,
}));

vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA256' },
  digestStringAsync: vi.fn((_algorithm: string, value: string) => Promise.resolve(value)),
}));

// The share module is imported for real so its error type matches production;
// its native/runtime dependencies stay mocked in the node project.
vi.mock('expo-sharing', () => ({
  isAvailableAsync: vi.fn(),
  shareAsync: vi.fn(),
}));

vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));

const shareRemoteFileMock = vi.hoisted(() => ({
  downloadRemoteFile: vi.fn(),
  getSafeCacheFilename: vi.fn(),
  getShareFailureKind: vi.fn(),
  shareLocalFile: vi.fn(),
  shareRemoteFile: vi.fn(),
}));

vi.mock('@/lib/share-remote-file', async importOriginal => {
  const actual = await importOriginal<typeof ShareRemoteFileModule>();
  return {
    ...actual,
    downloadRemoteFile: shareRemoteFileMock.downloadRemoteFile,
    getSafeCacheFilename: shareRemoteFileMock.getSafeCacheFilename,
    getShareFailureKind: shareRemoteFileMock.getShareFailureKind,
    shareLocalFile: shareRemoteFileMock.shareLocalFile,
    shareRemoteFile: shareRemoteFileMock.shareRemoteFile,
  };
});

vi.mock('@/lib/url-authority', async importOriginal => {
  const actual = await importOriginal<typeof UrlAuthority>();
  return {
    ...actual,
    isAllowedArtifactUrl: (url: string) =>
      actual.isAllowedArtifactUrl(url) || url.startsWith('https://example.test/'),
  };
});

const tempFileMock = vi.hoisted(() => ({ registerTempFile: vi.fn() }));

vi.mock('@/lib/temp-file-registry', () => ({
  observeTempFileDeletion: vi.fn(() => () => undefined),
  registerTempFile: tempFileMock.registerTempFile,
}));

type ActionSheetConfig = { options: string[]; cancelButtonIndex: number };

const showActionSheetWithOptions = vi.hoisted(() =>
  vi.fn<(config: ActionSheetConfig, callback?: (index?: number) => void) => void>()
);

vi.mock('@expo/react-native-action-sheet', () => ({
  useActionSheet: () => ({ showActionSheetWithOptions }),
}));

const toastMock = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock('sonner-native', () => ({ toast: toastMock }));

const getAttachmentDownloadUrlMutate = vi.hoisted(() => vi.fn());

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: {
      getAttachmentDownloadUrl: { mutate: getAttachmentDownloadUrlMutate },
    },
  },
}));

const reactNativeMock = vi.hoisted(() => ({
  Platform: { OS: 'ios' as string },
  useWindowDimensions: vi.fn(() => ({ width: 390, height: 844 })),
}));
const safeAreaMock = vi.hoisted(() => ({
  useSafeAreaInsets: vi.fn(() => ({ top: 0, bottom: 0 })),
}));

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
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: safeAreaMock.useSafeAreaInsets,
}));
vi.mock('@/lib/a11y/announce', () => ({
  announceForA11y: vi.fn(),
}));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  File: 'File',
  Share: 'Share',
}));
vi.mock('@/components/ui/image-viewer', () => ({ ImageViewer: 'ImageViewer' }));
vi.mock('expo-video', () => ({
  VideoView: 'VideoView',
  useVideoPlayer: () => ({ loop: false }),
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'StateSurface' }));
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666666' }),
}));
vi.mock('./chat-markdown-text', () => ({ ChatMarkdownText: 'ChatMarkdownText' }));

/** String-like `data:` URL with a declared length without allocating its body. */
function stringLikeDataUrl(prefix: string, length: number): string {
  const fake = {
    length,
    startsWith(search: string) {
      return prefix.startsWith(search);
    },
    endsWith() {
      return false;
    },
    slice(start: number, end?: number) {
      if (start === 0 && end !== undefined) {
        return prefix.slice(start, end);
      }
      return 'QUJD';
    },
    toString() {
      return prefix;
    },
  };
  return fake as unknown as string;
}

function makeFilePart(input: {
  id: string;
  mime: string;
  filename?: string;
  url: string;
}): FilePart {
  return {
    id: input.id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'file',
    mime: input.mime,
    url: input.url,
    ...(input.filename ? { filename: input.filename } : {}),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fileInstances.length = 0;
  setSignOutActive(false);
  __resetDocumentPreviewCacheForTests();
  __resetFilePartCacheForTests();
  __resetFilePartUrlResolverForTests();
  reactNativeMock.Platform.OS = 'ios';
  reactNativeMock.useWindowDimensions.mockReturnValue({ width: 390, height: 844 });
  safeAreaMock.useSafeAreaInsets.mockReturnValue({ top: 0, bottom: 0 });
  getAttachmentDownloadUrlMutate.mockReset();
  getAttachmentDownloadUrlMutate.mockResolvedValue({
    signedUrl: `${R2_URL}/signed`,
    key: 'k',
    expiresAt: '2099-01-01T00:00:00Z',
  });
  expoFileSystemMock.fileText.mockReset();
  expoFileSystemMock.previewBehavior.canPreview = true;
  expoFileSystemMock.previewBehavior.previewError = null;
  expoFileSystemMock.previewBehavior.exists = true;
  shareRemoteFileMock.getSafeCacheFilename.mockImplementation(
    ({ id, filename }: { id: string; filename: string }) => `${id}-${filename}`
  );
  tempFileMock.registerTempFile.mockReset();
  shareRemoteFileMock.getShareFailureKind.mockReturnValue('general');
  shareRemoteFileMock.shareLocalFile.mockResolvedValue(undefined);
  shareRemoteFileMock.shareRemoteFile.mockResolvedValue(undefined);
  shareRemoteFileMock.downloadRemoteFile.mockImplementation(
    ({ cacheFilename }: { cacheFilename: string }) => ({
      uri: `file:///cache/session-file-parts/${cacheFilename}`,
      delete: vi.fn(),
    })
  );
});

afterEach(() => {
  setSignOutActive(false);
});

async function mount(
  part: FilePart,
  onLongPress?: () => void,
  untrusted = false
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    const renderer = createElement(FilePartRenderer, { part, onLongPress });
    ref.current = TestRenderer.create(
      untrusted
        ? createElement(UntrustedTranscriptContext.Provider, { value: true }, renderer)
        : renderer
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

async function unmount(renderer: TestRenderer.ReactTestRenderer): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    renderer.unmount();
  });
}

async function press(node: TestRenderer.ReactTestInstance): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    (node.props.onPress as () => void)();
  });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });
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

function pressableByLabel(
  root: TestRenderer.ReactTestInstance,
  label: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'Pressable' &&
      node.props.accessibilityLabel === label
  );
}

function accessibleStatusNodes(
  root: TestRenderer.ReactTestInstance
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => node.type === AccessibleStatus);
}

function texts(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text')
    .map(node => {
      const children = node.props.children;
      if (Array.isArray(children)) {
        return children.join('');
      }
      return String(children ?? '');
    });
}

function first(nodes: TestRenderer.ReactTestInstance[]): TestRenderer.ReactTestInstance {
  const node = nodes[0];
  if (!node) {
    throw new Error('expected node not found');
  }
  return node;
}

function actionSheetCallback(): (index?: number) => void {
  const call = showActionSheetWithOptions.mock.calls[0];
  if (!call) {
    throw new Error('action sheet was not shown');
  }
  return call[1] as (index?: number) => void;
}

async function selectActionSheet(index: number): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    actionSheetCallback()(index);
  });
}

function actionSheetConfig(): ActionSheetConfig {
  const call = showActionSheetWithOptions.mock.calls.at(-1);
  if (!call) {
    throw new Error('action sheet was not shown');
  }
  return call[0];
}

function actionSheetOptions(): string[] {
  return actionSheetConfig().options;
}

async function selectActionSheetOption(label: string): Promise<void> {
  const options = actionSheetOptions();
  const index = options.indexOf(label);
  if (index === -1) {
    throw new Error(`option "${label}" missing from ${options.join(' | ')}`);
  }
  await selectActionSheet(index);
}

describe('writeDataUrlToCache inline data budget', () => {
  it('reports an oversized inline data URL as terminal before writing', async () => {
    const oversized = stringLikeDataUrl('data:application/pdf;base64,', 300 * 1024 * 1024);
    let failure: unknown = undefined;
    try {
      await __writeDataUrlToCacheForTests(oversized, {
        id: 'part-oversized',
        mime: 'application/pdf',
        filename: 'big.pdf',
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({ name: 'ShareRemoteFileError', reason: 'download-too-large' });
    expect(fileInstances).toHaveLength(0);
  });
});

describe('FilePartRenderer mounted', () => {
  it('shows a loading image instead of the inline payload while the cache write is pending', async () => {
    const write = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(function FilePending(
      directoryOrUri: unknown,
      filename?: string
    ) {
      const instance = {
        uri:
          typeof directoryOrUri === 'string'
            ? directoryOrUri
            : `file:///cache/session-file-parts/${filename}`,
        exists: true,
        write: vi.fn(() => write.promise),
        writeSync: vi.fn(),
        text: expoFileSystemMock.fileText,
        canPreview: vi.fn(() => Promise.resolve(true)),
        preview: vi.fn(() => Promise.resolve()),
        copy: vi.fn(() => Promise.resolve()),
        extension: '.png',
        delete: vi.fn(),
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });
    const dataUrl = 'data:image/png;base64,QUJD';
    cacheFilePart('part-1', { url: dataUrl, mime: 'image/png', filename: 'shot.png' });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: 'shot.png', url: dataUrl })
    );

    expect(findByType(renderer.root, 'Image')).toHaveLength(0);
    expect(
      renderer.root.findAll(node => node.props.accessibilityLabel === 'Loading image')
    ).toHaveLength(1);

    write.resolve(undefined);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const image = first(findByType(renderer.root, 'Image'));
    expect(image.props.source).toEqual({
      uri: 'file:///cache/session-file-parts/part-1-w1-shot.png',
    });

    await unmount(renderer);
  });

  it.each([
    { mime: 'image/png', filename: 'shot.png', label: 'Open shot.png full screen' },
    { mime: 'text/markdown', filename: 'readme.md', label: 'Preview readme.md' },
    { mime: 'application/pdf', filename: 'report.pdf', label: 'Open report.pdf' },
  ])(
    'forwards $mime long-press without replacing its normal tap',
    async ({ mime, filename, label }) => {
      expoFileSystemMock.fileText.mockResolvedValue('Attachment body');
      const url = `${R2_URL}/${filename}`;
      cacheFilePart('part-1', { url, mime, filename });
      const part = makeFilePart({ id: 'part-1', mime, filename, url: '' });
      const selected: string[] = [];
      const renderer = await mount(part, () => {
        selected.push(part.messageID);
      });
      const button = first(pressableByLabel(renderer.root, label));
      act(() => {
        (button.props.onLongPress as () => void)();
      });
      expect(selected).toEqual(['message-1']);
      expect(findByType(renderer.root, 'ImageViewer')).toHaveLength(0);
      expect(findByType(renderer.root, 'BottomSheet')).toHaveLength(0);
      expect(showActionSheetWithOptions).not.toHaveBeenCalled();
      await press(button);
      if (mime === 'image/png') {
        expect(first(findByType(renderer.root, 'ImageViewer')).props.uri).toBe(url);
      } else if (mime === 'text/markdown') {
        expect(first(findByType(renderer.root, 'ChatMarkdownText')).props.value).toBe(
          'Attachment body'
        );
      } else {
        await selectActionSheetOption('Open as text');
        expect(texts(renderer.root)).toContain('Attachment body');
      }
      expect(selected).toEqual(['message-1']);
      await unmount(renderer);
    }
  );

  it('plays a video part inline with native controls and shares it from the caption row', async () => {
    const url = `${R2_URL}/clip.mp4`;
    cacheFilePart('part-1', { url, mime: 'video/mp4', filename: 'clip.mp4' });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'video/mp4', filename: 'clip.mp4', url: '' })
    );

    const video = findByType(renderer.root, 'VideoView');
    expect(video).toHaveLength(1);
    expect(video[0]?.props.nativeControls).toBe(true);
    expect(video[0]?.props.contentFit).toBe('contain');
    // No full-screen viewer: the native player owns the enlarged surface.
    expect(findByType(renderer.root, 'ImageViewer')).toHaveLength(0);
    expect(texts(renderer.root)).toContain('clip.mp4');

    await press(first(pressableByLabel(renderer.root, 'Share clip.mp4')));
    await flushAsync();
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledWith(
      expect.objectContaining({
        url,
        cacheDirectoryName: 'session-file-parts',
        isAllowedUrl: expect.any(Function),
      })
    );
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledWith(
      expect.stringContaining('clip.mp4'),
      {
        mimeType: 'video/mp4',
      }
    );

    await unmount(renderer);
  });

  it('forwards image-error long-press without retrying until the normal tap', async () => {
    cacheFilePart('part-1', { url: `${R2_URL}/a.png`, mime: 'image/png', filename: 'shot.png' });
    const selected: string[] = [];
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: 'shot.png', url: '' }),
      () => {
        selected.push('message-1');
      }
    );
    act(() => {
      (first(findByType(renderer.root, 'Image')).props.onError as () => void)();
    });
    const retry = first(pressableByLabel(renderer.root, 'Image unavailable, retry loading'));
    act(() => {
      (retry.props.onLongPress as () => void)();
    });
    expect(selected).toEqual(['message-1']);
    expect(findByType(renderer.root, 'Image')).toHaveLength(0);
    expect(texts(renderer.root)).toContain('Image unavailable');
    await press(retry);
    expect(first(findByType(renderer.root, 'Image')).props.source).toEqual({
      uri: `${R2_URL}/a.png`,
    });
    expect(selected).toEqual(['message-1']);
    await unmount(renderer);
  });

  it('forwards image-presign failure long-press and preserves normal retry recovery', async () => {
    const uuid = '88888888-8888-4888-8888-888888888888';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.png`,
      mime: 'image/png',
      filename: `${uuid}.png`,
    });
    getAttachmentDownloadUrlMutate.mockRejectedValueOnce(new Error('presign failed'));
    const selected: string[] = [];
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: `${uuid}.png`, url: '' }),
      () => {
        selected.push('message-1');
      }
    );
    await flushAsync();
    const retry = first(pressableByLabel(renderer.root, 'Image unavailable, retry loading'));
    act(() => {
      (retry.props.onLongPress as () => void)();
    });
    expect(selected).toEqual(['message-1']);
    expect(findByType(renderer.root, 'Image')).toHaveLength(0);
    expect(texts(renderer.root)).toContain('Image unavailable');
    await press(retry);
    await flushAsync();
    expect(first(findByType(renderer.root, 'Image')).props.source).toEqual({
      uri: `${R2_URL}/signed`,
    });
    expect(selected).toEqual(['message-1']);
    await unmount(renderer);
  });

  it('does not render untrusted or local-network FilePart URLs', async () => {
    const hostileImage = await mount(
      makeFilePart({
        id: 'part-evil-image',
        mime: 'image/png',
        filename: 'shot.png',
        url: 'https://outside.example/shot.png',
      })
    );
    expect(findByType(hostileImage.root, 'Image')).toHaveLength(0);
    expect(findByType(hostileImage.root, 'ImageViewer')).toHaveLength(0);
    await unmount(hostileImage);

    const hostileVideo = await mount(
      makeFilePart({
        id: 'part-local-video',
        mime: 'video/mp4',
        filename: 'clip.mp4',
        url: 'http://127.0.0.1/clip.mp4',
      })
    );
    expect(findByType(hostileVideo.root, 'VideoView')).toHaveLength(0);
    await unmount(hostileVideo);
  });

  it('opens the full-screen viewer when an image FilePart is tapped', async () => {
    cacheFilePart('part-1', { url: `${R2_URL}/a.png`, mime: 'image/png', filename: 'shot.png' });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: 'shot.png', url: '' })
    );
    const root = renderer.root;

    const buttons = pressableByLabel(root, 'Open shot.png full screen');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.props.accessibilityRole).toBe('button');
    expect(findByType(root, 'ImageViewer')).toHaveLength(0);

    await press(first(buttons));

    const viewers = findByType(root, 'ImageViewer');
    expect(viewers).toHaveLength(1);
    expect(viewers[0]?.props).toMatchObject({ visible: true, uri: `${R2_URL}/a.png` });

    await unmount(renderer);
  });

  it('swaps the thumbnail to a retry row after the image reports an error', async () => {
    cacheFilePart('part-1', { url: `${R2_URL}/a.png`, mime: 'image/png', filename: 'shot.png' });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: 'shot.png', url: '' })
    );
    const root = renderer.root;

    const image = findByType(root, 'Image')[0];
    if (!image) {
      throw new Error('image not found');
    }
    await act(async () => {
      await Promise.resolve();
      (image.props.onError as () => void)();
    });

    expect(pressableByLabel(root, 'Open shot.png full screen')).toHaveLength(0);
    expect(pressableByLabel(root, 'Image unavailable, retry loading')).toHaveLength(1);
    expect(texts(root)).toContain('Image unavailable');

    await unmount(renderer);
  });

  it('keeps the retry chip through a failed renew', async () => {
    const uuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.png`,
      mime: 'image/png',
      filename: `${uuid}.png`,
    });
    overwriteFilePartCacheEntry('part-1', {
      url: `${R2_URL}/signed`,
      mime: 'image/png',
      filename: `${uuid}.png`,
      urlExpiresAt: Date.now() - 1000,
    });

    // A pending presign keeps the renew in flight after the read-path kick.
    const renewHolder: { reject?: (error: Error) => void } = {};
    getAttachmentDownloadUrlMutate.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        renewHolder.reject = reject;
      })
    );

    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: `${uuid}.png`, url: '' })
    );
    const root = renderer.root;

    await flushAsync();

    // The image errors while the renew is in flight: the retry chip shows at
    // once and must not be hidden by the renew.
    const image = findByType(root, 'Image')[0];
    if (!image) {
      throw new Error('image not found');
    }
    await act(async () => {
      await Promise.resolve();
      (image.props.onError as () => void)();
    });

    expect(pressableByLabel(root, 'Image unavailable, retry loading')).toHaveLength(1);
    expect(texts(root)).toContain('Image unavailable');

    await act(async () => {
      renewHolder.reject?.(new Error('renew failed'));
      await Promise.resolve();
    });
    await flushAsync();

    // The renew failed and the URL is unchanged, so the retry chip stays.
    expect(pressableByLabel(root, 'Image unavailable, retry loading')).toHaveLength(1);
    expect(texts(root)).toContain('Image unavailable');

    await unmount(renderer);
  });

  it('clears the retry chip after a successful renew that follows an image error', async () => {
    const uuid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.png`,
      mime: 'image/png',
      filename: `${uuid}.png`,
    });
    overwriteFilePartCacheEntry('part-1', {
      url: `${R2_URL}/stale`,
      mime: 'image/png',
      filename: `${uuid}.png`,
      urlExpiresAt: Date.now() - 1000,
    });

    // A pending presign keeps the renew in flight, then lands a fresh URL.
    const renewHolder: {
      resolve?: (value: { signedUrl: string; key: string; expiresAt: string }) => void;
    } = {};
    getAttachmentDownloadUrlMutate.mockReturnValueOnce(
      new Promise(resolve => {
        renewHolder.resolve = resolve;
      })
    );

    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: `${uuid}.png`, url: '' })
    );
    const root = renderer.root;

    await flushAsync();

    // The image errors while the renew is in flight; the chip shows at once.
    const image = findByType(root, 'Image')[0];
    if (!image) {
      throw new Error('image not found');
    }
    await act(async () => {
      await Promise.resolve();
      (image.props.onError as () => void)();
    });

    expect(pressableByLabel(root, 'Image unavailable, retry loading')).toHaveLength(1);

    // The renew succeeds with a fresh signed URL: the error clears in the same
    // render, so the chip disappears and the image shows the new URL.
    await act(async () => {
      renewHolder.resolve?.({
        signedUrl: `${R2_URL}/fresh`,
        key: 'k',
        expiresAt: '2099-01-01T00:00:00Z',
      });
      await Promise.resolve();
    });
    await flushAsync();

    expect(pressableByLabel(root, 'Image unavailable, retry loading')).toHaveLength(0);
    const reRendered = findByType(root, 'Image')[0];
    expect(reRendered?.props.source).toEqual({ uri: `${R2_URL}/fresh` });

    await unmount(renderer);
  });

  it('keeps the open viewer mounted after a failed renew leaves imageFailed set', async () => {
    const uuid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.png`,
      mime: 'image/png',
      filename: `${uuid}.png`,
    });
    overwriteFilePartCacheEntry('part-1', {
      url: `${R2_URL}/signed`,
      mime: 'image/png',
      filename: `${uuid}.png`,
      urlExpiresAt: Date.now() - 1000,
    });

    // A pending presign keeps the renew in flight after the read-path kick.
    const renewHolder: { reject?: (error: Error) => void } = {};
    getAttachmentDownloadUrlMutate.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        renewHolder.reject = reject;
      })
    );

    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: `${uuid}.png`, url: '' })
    );
    const root = renderer.root;

    await flushAsync();

    // Open the viewer before the renew settles.
    await press(first(pressableByLabel(root, `Open ${uuid}.png full screen`)));
    expect(findByType(root, 'ImageViewer')).toHaveLength(1);

    // The image errors while the renew is in flight.
    const image = findByType(root, 'Image')[0];
    if (!image) {
      throw new Error('image not found');
    }
    await act(async () => {
      await Promise.resolve();
      (image.props.onError as () => void)();
    });

    // The renew fails: renewing clears but the open viewer must stay mounted
    // instead of swapping the tree to the retry chip.
    await act(async () => {
      renewHolder.reject?.(new Error('renew failed'));
      await Promise.resolve();
    });
    await flushAsync();

    expect(findByType(root, 'ImageViewer')).toHaveLength(1);
    expect(pressableByLabel(root, 'Image unavailable, retry loading')).toHaveLength(0);
    expect(pressableByLabel(root, `Open ${uuid}.png full screen`)).toHaveLength(1);

    await unmount(renderer);
  });

  it('previews a markdown FilePart with the decoded text', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Hello');
    cacheFilePart('part-1', {
      url: 'data:text/markdown;base64,QUJD',
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;

    const buttons = pressableByLabel(root, 'Preview readme.md');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.props.accessibilityRole).toBe('button');

    await press(first(buttons));
    await flushAsync();

    const markdown = findByType(root, 'ChatMarkdownText');
    expect(markdown).toHaveLength(1);
    expect(markdown[0]?.props.value).toBe('# Hello');
    expect(tempFileMock.registerTempFile).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('offers the native preview beside the text and share choices for a document', async () => {
    cacheFilePart('part-1', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url: '' })
    );
    const root = renderer.root;

    const buttons = pressableByLabel(root, 'Open report.pdf');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.props.accessibilityRole).toBe('button');

    await press(first(buttons));

    expect(showActionSheetWithOptions).toHaveBeenCalledTimes(1);
    expect(actionSheetOptions()).toEqual([
      'Preview report.pdf',
      'Open as text',
      'Open in external app',
      'Cancel',
    ]);
    expect(actionSheetConfig().cancelButtonIndex).toBe(3);

    await unmount(renderer);
  });

  it('keeps only the text and share choices for a file that has no document preview', async () => {
    cacheFilePart('part-1', {
      url: 'data:application/zip;base64,QUJD',
      mime: 'application/zip',
      filename: 'bundle.zip',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/zip', filename: 'bundle.zip', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open bundle.zip')));

    expect(actionSheetOptions()).toEqual(['Open as text', 'Open in external app', 'Cancel']);
    expect(actionSheetConfig().cancelButtonIndex).toBe(2);

    await unmount(renderer);
  });

  it('opens the text modal for "Open as text"', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('plain text body');
    cacheFilePart('part-1', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open report.pdf')));
    await selectActionSheetOption('Open as text');
    await flushAsync();

    expect(texts(root)).toContain('plain text body');
    expect(findByType(root, 'ChatMarkdownText')).toHaveLength(0);

    await unmount(renderer);
  });

  it('shares a captured data: URL as a file:// URI via shareLocalFile for "Open in external app"', async () => {
    cacheFilePart('part-1', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await flushAsync();

    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledWith(
      'file:///cache/session-file-parts/part-1-w1-report.pdf',
      { mimeType: 'application/pdf' }
    );

    await unmount(renderer);
  });

  it('resolves a cached file:// URI (from a data: write) for text preview without re-downloading', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Hello');
    cacheFilePart('part-1', {
      url: 'data:text/markdown;base64,QUJD',
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await flushAsync();

    const markdown = findByType(root, 'ChatMarkdownText');
    expect(markdown).toHaveLength(1);
    expect(markdown[0]?.props.value).toBe('# Hello');
    expect(shareRemoteFileMock.downloadRemoteFile).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('shares a cached file:// URI (from a data: write) via shareLocalFile without re-downloading', async () => {
    cacheFilePart('part-1', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await flushAsync();

    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledWith(
      'file:///cache/session-file-parts/part-1-w1-report.pdf',
      { mimeType: 'application/pdf' }
    );
    expect(shareRemoteFileMock.downloadRemoteFile).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('shows an unavailable row for an uncached file:// part.url', async () => {
    const renderer = await mount(
      makeFilePart({
        id: 'part-1',
        mime: 'image/png',
        filename: 'shot.png',
        url: 'file:///etc/passwd',
      })
    );
    const root = renderer.root;

    expect(pressableByLabel(root, 'Open shot.png full screen')).toHaveLength(0);
    expect(texts(root)).toContain('Image unavailable');

    await unmount(renderer);
  });

  it('toasts "Preview unavailable" for an uncached file:// part.url chip', async () => {
    const renderer = await mount(
      makeFilePart({
        id: 'part-1',
        mime: 'application/pdf',
        filename: 'report.pdf',
        url: 'file:///etc/passwd',
      })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open report.pdf')));

    expect(toastMock.error).toHaveBeenCalledWith('Preview unavailable', undefined);
    expect(announceForA11y).toHaveBeenCalledWith('Preview unavailable');
    expect(showActionSheetWithOptions).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('downloads an http(s) URL into the shared cache and shares it for "Open in external app"', async () => {
    cacheFilePart('part-1', {
      url: `${R2_URL}/report.pdf`,
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await flushAsync();

    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledWith(
      expect.objectContaining({
        url: `${R2_URL}/report.pdf`,
        cacheDirectoryName: 'session-file-parts',
        isAllowedUrl: expect.any(Function),
      })
    );
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledWith(
      expect.stringContaining('report.pdf'),
      { mimeType: 'application/pdf' }
    );
    expect(tempFileMock.registerTempFile).toHaveBeenCalledWith(
      expect.stringContaining('report.pdf')
    );

    await unmount(renderer);
  });

  it('shows a loading indicator while the markdown text resolves', async () => {
    expoFileSystemMock.fileText.mockReturnValue(new Promise<string>(() => undefined));
    cacheFilePart('part-1', {
      url: 'data:text/markdown;base64,QUJD',
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Preview readme.md')));

    expect(findByType(root, 'ActivityIndicator')).toHaveLength(1);

    await unmount(renderer);
  });

  it.each([
    ['ios', 'text/markdown', 'readme.md'],
    ['android', 'text/markdown', 'readme.md'],
    ['ios', 'text/plain', 'file.txt'],
    ['android', 'text/plain', 'file.txt'],
  ])(
    'centers the empty %s %s preview outside its content scroller',
    async (platform, mime, filename) => {
      reactNativeMock.Platform.OS = platform;
      expoFileSystemMock.fileText.mockResolvedValue('');
      cacheFilePart('part-1', { url: `data:${mime};base64,QUJD`, mime, filename });
      const renderer = await mount(makeFilePart({ id: 'part-1', mime, filename, url: '' }));
      const root = renderer.root;
      const markdown = mime === 'text/markdown';
      await press(first(pressableByLabel(root, `${markdown ? 'Preview' : 'Open'} ${filename}`)));
      if (!markdown) {
        await selectActionSheetOption('Open as text');
      }
      await flushAsync();

      expect(texts(root)).toContain('This file is empty.');
      expect(findByType(root, 'CenteredState')).toHaveLength(1);
      expect(findByType(root, 'ScrollView')).toHaveLength(0);
      expect(findByType(root, 'SheetHeader')).toHaveLength(1);
      await unmount(renderer);
    }
  );

  it('shares the source file from the header Share on an empty markdown preview', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('');
    cacheFilePart('part-1', {
      url: 'data:text/markdown;base64,',
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await flushAsync();

    expect(texts(root)).toContain('This file is empty.');

    const headers = findByType(root, 'SheetHeader');
    expect(headers).toHaveLength(1);
    expect(headers[0]?.props.onShare).toBeTypeOf('function');
    // Filenames truncate in the middle so the extension stays visible.
    expect(headers[0]?.props.titleEllipsis).toBe('middle');

    await act(async () => {
      await Promise.resolve();
      (first(headers).props.onShare as () => void)();
    });
    await flushAsync();

    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledWith(
      'file:///cache/session-file-parts/part-1-w1-readme.md',
      { mimeType: 'text/markdown' }
    );

    await unmount(renderer);
  });

  it('shows an error and retry when the text fails to load', async () => {
    expoFileSystemMock.fileText.mockRejectedValue(new Error('boom'));
    cacheFilePart('part-1', {
      url: 'data:text/markdown;base64,QUJD',
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await flushAsync();

    expect(texts(root)).toContain('Could not load this file.');
    expect(pressableByLabel(root, 'Retry loading file')).toHaveLength(1);
    expect(findByType(root, 'CenteredState')).toHaveLength(1);
    expect(findByType(root, 'ScrollView')).toHaveLength(0);
    expoFileSystemMock.fileText.mockResolvedValue('Recovered');
    await press(first(pressableByLabel(root, 'Retry loading file')));
    await flushAsync();
    expect(findByType(root, 'CenteredState')).toHaveLength(0);
    expect(findByType(root, 'ScrollView')).toHaveLength(1);
    expect(first(findByType(root, 'ChatMarkdownText')).props.value).toBe('Recovered');

    await unmount(renderer);
  });

  it('shows the load error when a text preview fails during a reverted sign-out', async () => {
    const text = Promise.withResolvers<string>();
    expoFileSystemMock.fileText.mockReturnValueOnce(text.promise);
    cacheFilePart('part-1', {
      url: 'data:text/markdown;base64,QUJD',
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await act(async () => {
      setSignOutActive(true);
      text.reject(new Error('boom'));
      await Promise.resolve();
    });
    await act(async () => {
      setSignOutActive(false);
      await Promise.resolve();
    });
    await flushAsync();

    expect(findByType(root, 'ActivityIndicator')).toHaveLength(0);
    expect(pressableByLabel(root, 'Retry loading file')).toHaveLength(1);
    expect(texts(root)).toContain('Could not load this file.');

    await unmount(renderer);
  });

  it('shows an unavailable message without retry when the text download cannot succeed', async () => {
    shareRemoteFileMock.downloadRemoteFile.mockRejectedValue(new Error('download-too-large'));
    shareRemoteFileMock.getShareFailureKind.mockReturnValue('file-unavailable');
    const renderer = await mount(
      makeFilePart({
        id: 'part-1',
        mime: 'text/markdown',
        filename: 'readme.md',
        url: `${R2_URL}/readme.md`,
      })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await flushAsync();

    expect(texts(root)).toContain('This file is no longer available to download');
    expect(pressableByLabel(root, 'Retry loading file')).toHaveLength(0);

    await unmount(renderer);
  });

  it('shows an unavailable row for an image with no usable URL', async () => {
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: 'shot.png', url: '' })
    );
    const root = renderer.root;

    expect(pressableByLabel(root, 'Open shot.png full screen')).toHaveLength(0);
    expect(texts(root)).toContain('Image unavailable');

    await unmount(renderer);
  });

  it('toasts "Preview unavailable" when a chip has no usable URL', async () => {
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url: '' })
    );
    const root = renderer.root;

    const buttons = pressableByLabel(root, 'Open report.pdf');
    expect(buttons).toHaveLength(1);

    await press(first(buttons));

    expect(toastMock.error).toHaveBeenCalledWith('Preview unavailable', undefined);
    expect(announceForA11y).toHaveBeenCalledWith('Preview unavailable');
    expect(showActionSheetWithOptions).not.toHaveBeenCalled();
    expect(findByType(root, 'BottomSheet')).toHaveLength(0);

    await unmount(renderer);
  });

  it('toasts when sharing is unavailable on the device', async () => {
    cacheFilePart('part-1', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url: '' })
    );
    const root = renderer.root;

    shareRemoteFileMock.shareLocalFile.mockRejectedValueOnce(new Error('boom'));
    shareRemoteFileMock.getShareFailureKind.mockReturnValueOnce('sharing-unavailable');

    await press(first(pressableByLabel(root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await flushAsync();

    expect(toastMock.error).toHaveBeenCalledWith(
      'File sharing is not available on this device.',
      undefined
    );
    expect(announceForA11y).toHaveBeenCalledWith('File sharing is not available on this device.');

    await unmount(renderer);
  });

  it('opens a document through the platform preview with the part MIME', async () => {
    const copyDelete = vi.fn();
    shareRemoteFileMock.downloadRemoteFile.mockResolvedValue({
      uri: 'file:///cache/session-file-parts/part-1-report.pdf',
      delete: copyDelete,
    });
    const renderer = await mount(
      makeFilePart({
        id: 'part-1',
        mime: 'application/pdf',
        filename: 'report.pdf',
        url: `${R2_URL}/report.pdf`,
      })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open report.pdf')));
    await selectActionSheetOption('Preview report.pdf');
    await flushAsync();

    const previewCopy = fileInstances.find(
      instance => instance.uri === 'file:///cache/session-file-parts/part-1-report.pdf'
    );
    expect(previewCopy?.canPreview).toHaveBeenCalledWith({ mimeType: 'application/pdf' });
    expect(previewCopy?.preview).toHaveBeenCalledWith({
      mimeType: 'application/pdf',
      title: 'report.pdf',
    });
    expect(copyDelete).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('isolates untrusted document preview copies from trusted copies', async () => {
    const part = makeFilePart({
      id: 'part-1',
      mime: 'application/pdf',
      filename: 'shared.pdf',
      url: `${R2_URL}/shared.pdf`,
    });
    const trustedRenderer = await mount(part);
    await press(first(pressableByLabel(trustedRenderer.root, 'Open shared.pdf')));
    await selectActionSheetOption('Preview shared.pdf');
    await flushAsync();
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(1);
    const trustedArgs = shareRemoteFileMock.downloadRemoteFile.mock.calls[0]?.[0] as {
      cacheFilename: string;
    };
    await unmount(trustedRenderer);
    showActionSheetWithOptions.mockClear();

    const untrustedRenderer = await mount(part, undefined, true);
    await press(first(pressableByLabel(untrustedRenderer.root, 'Open shared.pdf')));
    await selectActionSheetOption('Preview shared.pdf');
    await flushAsync();

    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(2);
    const untrustedArgs = shareRemoteFileMock.downloadRemoteFile.mock.calls[1]?.[0] as {
      cacheFilename: string;
    };
    expect(trustedArgs.cacheFilename).toBe('doc-private-part-1-shared.pdf');
    expect(untrustedArgs.cacheFilename).toBe('doc-public-part-1-shared.pdf');
    expect(untrustedArgs.cacheFilename).not.toBe(trustedArgs.cacheFilename);

    await unmount(untrustedRenderer);
  });

  it('toasts "Preview unavailable" and drops the preview choice when no viewer handles the document', async () => {
    expoFileSystemMock.previewBehavior.canPreview = false;
    const copyDelete = vi.fn();
    shareRemoteFileMock.downloadRemoteFile.mockResolvedValue({
      uri: 'file:///cache/session-file-parts/part-1-report.pdf',
      delete: copyDelete,
    });
    const renderer = await mount(
      makeFilePart({
        id: 'part-1',
        mime: 'application/pdf',
        filename: 'report.pdf',
        url: `${R2_URL}/report.pdf`,
      })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open report.pdf')));
    await selectActionSheetOption('Preview report.pdf');
    await flushAsync();

    expect(toastMock.error).toHaveBeenCalledWith('Preview unavailable', undefined);
    expect(announceForA11y).toHaveBeenCalledWith('Preview unavailable');
    expect(copyDelete).toHaveBeenCalledTimes(1);
    const rejected = fileInstances.find(
      instance => instance.uri === 'file:///cache/session-file-parts/part-1-report.pdf'
    );
    expect(rejected?.preview).not.toHaveBeenCalled();

    showActionSheetWithOptions.mockClear();
    toastMock.error.mockClear();
    await press(first(pressableByLabel(root, 'Open report.pdf')));
    expect(actionSheetOptions()).toEqual(['Open as text', 'Open in external app', 'Cancel']);

    await unmount(renderer);
  });

  it('toasts a retryable message when the document cannot be downloaded', async () => {
    shareRemoteFileMock.downloadRemoteFile.mockRejectedValue(new Error('offline'));
    const renderer = await mount(
      makeFilePart({
        id: 'part-1',
        mime: 'application/pdf',
        filename: 'report.pdf',
        url: `${R2_URL}/report.pdf`,
      })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open report.pdf')));
    await selectActionSheetOption('Preview report.pdf');
    await flushAsync();

    expect(toastMock.error).toHaveBeenCalledWith('Could not load this file. Try again.', undefined);
    expect(announceForA11y).toHaveBeenCalledWith('Could not load this file. Try again.');
    expect(findByType(root, 'ActivityIndicator')).toHaveLength(0);

    await unmount(renderer);
  });

  it('toasts a terminal message when the document download cannot succeed', async () => {
    shareRemoteFileMock.downloadRemoteFile.mockRejectedValue(new Error('download-too-large'));
    shareRemoteFileMock.getShareFailureKind.mockReturnValue('file-unavailable');
    const renderer = await mount(
      makeFilePart({
        id: 'part-1',
        mime: 'application/pdf',
        filename: 'report.pdf',
        url: `${R2_URL}/report.pdf`,
      })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open report.pdf')));
    await selectActionSheetOption('Preview report.pdf');
    await flushAsync();

    expect(toastMock.error).toHaveBeenCalledWith(
      'This file is no longer available to download',
      undefined
    );
    expect(announceForA11y).toHaveBeenCalledWith('This file is no longer available to download');
    expect(toastMock.error).not.toHaveBeenCalledWith(
      'Could not load this file. Try again.',
      undefined
    );
    expect(findByType(root, 'ActivityIndicator')).toHaveLength(0);

    await unmount(renderer);
  });

  it('passes a share action to the image viewer and shares an http(s) URL via shareRemoteFile', async () => {
    cacheFilePart('part-1', { url: `${R2_URL}/a.png`, mime: 'image/png', filename: 'shot.png' });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: 'shot.png', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open shot.png full screen')));

    const viewers = findByType(root, 'ImageViewer');
    expect(viewers).toHaveLength(1);
    expect(viewers[0]?.props.onShare).toBeTypeOf('function');
    expect(viewers[0]?.props.sharing).toBe(false);

    await act(async () => {
      await Promise.resolve();
      (first(viewers).props.onShare as () => void)();
    });
    await flushAsync();

    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledWith(
      expect.objectContaining({
        url: `${R2_URL}/a.png`,
        cacheDirectoryName: 'session-file-parts',
        isAllowedUrl: expect.any(Function),
      })
    );
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledWith(
      expect.stringContaining('shot.png'),
      { mimeType: 'image/png' }
    );

    await unmount(renderer);
  });

  it('shares a captured data: image through the viewer via shareLocalFile', async () => {
    cacheFilePart('part-1', {
      url: 'data:image/png;base64,QUJD',
      mime: 'image/png',
      filename: 'shot.png',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: 'shot.png', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open shot.png full screen')));

    const viewers = findByType(root, 'ImageViewer');
    await act(async () => {
      await Promise.resolve();
      (first(viewers).props.onShare as () => void)();
    });
    await flushAsync();

    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledWith(
      'file:///cache/session-file-parts/part-1-w1-shot.png',
      { mimeType: 'image/png' }
    );

    await unmount(renderer);
  });

  it('shares a captured data: markdown through the preview sheet via shareLocalFile', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Hello');
    cacheFilePart('part-1', {
      url: 'data:text/markdown;base64,QUJD',
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await flushAsync();

    const headers = findByType(root, 'SheetHeader');
    expect(headers).toHaveLength(1);
    expect(headers[0]?.props.onShare).toBeTypeOf('function');

    await act(async () => {
      await Promise.resolve();
      (first(headers).props.onShare as () => void)();
    });
    await flushAsync();

    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledWith(
      'file:///cache/session-file-parts/part-1-w1-readme.md',
      { mimeType: 'text/markdown' }
    );

    await unmount(renderer);
  });

  it('shares an http(s) markdown through the preview sheet via shareRemoteFile', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Hello');
    cacheFilePart('part-1', {
      url: `${R2_URL}/readme.md`,
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await flushAsync();

    const headers = findByType(root, 'SheetHeader');
    await act(async () => {
      await Promise.resolve();
      (first(headers).props.onShare as () => void)();
    });
    await flushAsync();

    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledWith(
      expect.objectContaining({
        url: `${R2_URL}/readme.md`,
        cacheDirectoryName: 'session-file-parts',
        isAllowedUrl: expect.any(Function),
      })
    );
    const downloaded = shareRemoteFileMock.downloadRemoteFile.mock.results[0]?.value as
      | { uri: string }
      | undefined;
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledWith(downloaded?.uri, {
      mimeType: 'text/markdown',
    });

    await unmount(renderer);
  });

  it('shares a renewed signed URL from the preview cache without downloading again', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Cached');
    const part = makeFilePart({
      id: 'part-1',
      mime: 'text/markdown',
      filename: 'readme.md',
      url: `${R2_URL}/readme.md?download=1`,
    });
    const firstRenderer = await mount(part);
    await press(first(pressableByLabel(firstRenderer.root, 'Preview readme.md')));
    await flushAsync();
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(1);
    const downloaded = shareRemoteFileMock.downloadRemoteFile.mock.results[0]?.value as
      | { uri: string }
      | undefined;
    await unmount(firstRenderer);

    const renewedRenderer = await mount({
      ...part,
      url: `${R2_URL}/readme.md?download=2`,
    });
    await press(first(pressableByLabel(renewedRenderer.root, 'Preview readme.md')));
    await flushAsync();
    const headers = findByType(renewedRenderer.root, 'SheetHeader');
    await act(async () => {
      await Promise.resolve();
      (first(headers).props.onShare as () => void)();
    });
    await flushAsync();

    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledWith(downloaded?.uri, {
      mimeType: 'text/markdown',
    });

    await unmount(renewedRenderer);
  });

  it('keeps a preview-cached copy when sharing it fails', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Hello');
    cacheFilePart('part-1', {
      url: `${R2_URL}/readme.md`,
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;
    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await flushAsync();
    const downloaded = shareRemoteFileMock.downloadRemoteFile.mock.results[0]?.value as
      | { uri: string }
      | undefined;
    const cachedUri = downloaded?.uri as string;

    shareRemoteFileMock.shareLocalFile.mockRejectedValueOnce(new Error('boom'));
    const headers = findByType(root, 'SheetHeader');
    await act(async () => {
      await Promise.resolve();
      (first(headers).props.onShare as () => void)();
    });
    await flushAsync();

    const cachedFiles = fileInstances.filter(instance => instance.uri === cachedUri);
    expect(cachedFiles.length).toBeGreaterThan(0);
    expect(cachedFiles.every(instance => instance.delete.mock.calls.length === 0)).toBe(true);
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('keeps a preview-cached copy when the share is cancelled', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Hello');
    cacheFilePart('part-1', {
      url: `${R2_URL}/readme.md`,
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;
    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await flushAsync();
    const downloaded = shareRemoteFileMock.downloadRemoteFile.mock.results[0]?.value as
      | { uri: string }
      | undefined;
    const cachedUri = downloaded?.uri as string;

    shareRemoteFileMock.shareLocalFile.mockResolvedValueOnce('cancelled');
    const headers = findByType(root, 'SheetHeader');
    await act(async () => {
      await Promise.resolve();
      (first(headers).props.onShare as () => void)();
    });
    await flushAsync();

    const cachedFiles = fileInstances.filter(instance => instance.uri === cachedUri);
    expect(cachedFiles.length).toBeGreaterThan(0);
    expect(cachedFiles.every(instance => instance.delete.mock.calls.length === 0)).toBe(true);
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('keeps a preview-cached copy when the auth epoch changes during sharing', async () => {
    const share = Promise.withResolvers<undefined>();
    expoFileSystemMock.fileText.mockResolvedValue('# Hello');
    cacheFilePart('part-1', {
      url: `${R2_URL}/readme.md`,
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;
    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await flushAsync();
    const downloaded = shareRemoteFileMock.downloadRemoteFile.mock.results[0]?.value as
      | { uri: string }
      | undefined;
    const cachedUri = downloaded?.uri as string;

    shareRemoteFileMock.shareLocalFile.mockReturnValueOnce(share.promise);
    const headers = findByType(root, 'SheetHeader');
    await act(async () => {
      await Promise.resolve();
      (first(headers).props.onShare as () => void)();
    });
    await flushAsync();
    await act(async () => {
      bumpAuthEpoch();
      share.resolve(undefined);
      await Promise.resolve();
    });
    await flushAsync();

    const cachedFiles = fileInstances.filter(instance => instance.uri === cachedUri);
    expect(cachedFiles.length).toBeGreaterThan(0);
    expect(cachedFiles.every(instance => instance.delete.mock.calls.length === 0)).toBe(true);
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('renders share failures inline in the image viewer instead of toasting', async () => {
    cacheFilePart('part-1', { url: `${R2_URL}/a.png`, mime: 'image/png', filename: 'shot.png' });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: 'shot.png', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open shot.png full screen')));

    shareRemoteFileMock.shareLocalFile.mockRejectedValueOnce(new Error('boom'));

    const viewers = findByType(root, 'ImageViewer');
    await act(async () => {
      await Promise.resolve();
      (first(viewers).props.onShare as () => void)();
    });
    await flushAsync();

    const updated = findByType(root, 'ImageViewer');
    expect(updated[0]?.props.shareError).not.toBeNull();
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('toasts a share failure that lands after the viewer closed', async () => {
    cacheFilePart('part-1', { url: `${R2_URL}/a.png`, mime: 'image/png', filename: 'shot.png' });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: 'shot.png', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open shot.png full screen')));

    const shareHolder: { reject?: (error: Error) => void } = {};
    shareRemoteFileMock.shareLocalFile.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        shareHolder.reject = reject;
      })
    );

    const viewers = findByType(root, 'ImageViewer');
    await act(async () => {
      await Promise.resolve();
      (first(viewers).props.onShare as () => void)();
    });

    // Close the viewer while the share is in flight.
    const openViewers = findByType(root, 'ImageViewer');
    await act(async () => {
      await Promise.resolve();
      (first(openViewers).props.onClose as () => void)();
    });

    await act(async () => {
      shareHolder.reject?.(new Error('boom'));
      await Promise.resolve();
    });
    await flushAsync();

    expect(toastMock.error).toHaveBeenCalledWith('Share failed', undefined);
    expect(announceForA11y).toHaveBeenCalledWith('Share failed');

    await unmount(renderer);
  });

  it('renders share failures inline in the Markdown preview instead of toasting', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Hello');
    cacheFilePart('part-1', {
      url: 'data:text/markdown;base64,QUJD',
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await flushAsync();

    shareRemoteFileMock.shareLocalFile.mockRejectedValueOnce(new Error('boom'));

    const headers = findByType(root, 'SheetHeader');
    await act(async () => {
      await Promise.resolve();
      (first(headers).props.onShare as () => void)();
    });
    await flushAsync();

    expect(texts(root)).toContain('Share failed');
    expect(toastMock.error).not.toHaveBeenCalled();

    const statuses = accessibleStatusNodes(root);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.props.message).toBe('Share failed');
    expect(statuses[0]?.props.className).toBe('px-4 pt-2 text-sm');
    const statusText = findByType(first(statuses), 'Text');
    expect(statusText[0]?.props.className).toContain('text-destructive');

    await unmount(renderer);
  });

  it('renders the share error outside the scroll view, directly under the header', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Hello');
    cacheFilePart('part-1', {
      url: 'data:text/markdown;base64,QUJD',
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await flushAsync();

    shareRemoteFileMock.shareLocalFile.mockRejectedValueOnce(new Error('boom'));

    const headers = findByType(root, 'SheetHeader');
    await act(async () => {
      await Promise.resolve();
      (first(headers).props.onShare as () => void)();
    });
    await flushAsync();

    expect(texts(root)).toContain('Share failed');
    const scrollViews = findByType(root, 'ScrollView');
    expect(scrollViews).toHaveLength(1);
    expect(texts(first(scrollViews))).not.toContain('Share failed');

    await unmount(renderer);
  });

  it('renders the retryable share error inline in the image viewer', async () => {
    cacheFilePart('part-1', { url: `${R2_URL}/a.png`, mime: 'image/png', filename: 'shot.png' });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: 'shot.png', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Open shot.png full screen')));

    shareRemoteFileMock.downloadRemoteFile.mockRejectedValueOnce(new Error('network down'));
    shareRemoteFileMock.getShareFailureKind.mockReturnValueOnce('retry');

    const viewers = findByType(root, 'ImageViewer');
    await act(async () => {
      await Promise.resolve();
      (first(viewers).props.onShare as () => void)();
    });
    await flushAsync();

    const updated = findByType(root, 'ImageViewer');
    expect(updated[0]?.props.shareError).toBe('Failed to share file. Please try again.');
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('renders the non-retryable share error inline in the Markdown preview', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Hello');
    cacheFilePart('part-1', {
      url: 'data:text/markdown;base64,QUJD',
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, 'Preview readme.md')));
    await flushAsync();

    shareRemoteFileMock.shareLocalFile.mockRejectedValueOnce(new Error('boom'));
    shareRemoteFileMock.getShareFailureKind.mockReturnValueOnce('sharing-unavailable');

    const headers = findByType(root, 'SheetHeader');
    await act(async () => {
      await Promise.resolve();
      (first(headers).props.onShare as () => void)();
    });
    await flushAsync();

    expect(texts(root)).toContain('File sharing is not available on this device.');
    expect(toastMock.error).not.toHaveBeenCalled();

    const statuses = accessibleStatusNodes(root);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.props.message).toBe('File sharing is not available on this device.');

    await unmount(renderer);
  });

  it('presigns a markdown attachment and previews its text', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Attachment');
    const uuid = '11111111-1111-4111-8111-111111111111';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: `${uuid}.md`, url: '' })
    );
    const root = renderer.root;

    await flushAsync();

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledWith({
      messageUuid: uuid,
      filename: `${uuid}.md`,
    });

    await press(first(pressableByLabel(root, `Preview ${uuid}.md`)));
    await flushAsync();

    const markdown = findByType(root, 'ChatMarkdownText');
    expect(markdown).toHaveLength(1);
    expect(markdown[0]?.props.value).toBe('# Attachment');
    expect(toastMock.error).not.toHaveBeenCalledWith('Preview unavailable', undefined);

    await unmount(renderer);
  });

  it('opens the markdown modal after a tap during the presign resolves', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Attachment');
    const uuid = '33333333-3333-4333-8333-333333333333';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
    });
    const presignHolder: {
      resolve?: (value: { signedUrl: string; key: string; expiresAt: string }) => void;
    } = {};
    getAttachmentDownloadUrlMutate.mockReturnValueOnce(
      new Promise(resolve => {
        presignHolder.resolve = resolve;
      })
    );

    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: `${uuid}.md`, url: '' })
    );
    const root = renderer.root;

    // The presign is still in flight, so the chip is busy. A tap during that
    // window must open the modal once the URL lands, without a second tap.
    await press(first(pressableByLabel(root, `Preview ${uuid}.md`)));
    expect(findByType(root, 'BottomSheet')).toHaveLength(0);

    await act(async () => {
      presignHolder.resolve?.({
        signedUrl: `${R2_URL}/signed`,
        key: 'k',
        expiresAt: '2099-01-01T00:00:00Z',
      });
      await Promise.resolve();
    });
    await flushAsync();

    const markdown = findByType(root, 'ChatMarkdownText');
    expect(markdown).toHaveLength(1);
    expect(markdown[0]?.props.value).toBe('# Attachment');

    await unmount(renderer);
  });

  it('shows a retry toast when the presign fails, then opens after a successful retry', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Attachment');
    const uuid = '22222222-2222-4222-8222-222222222222';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
    });
    getAttachmentDownloadUrlMutate.mockRejectedValueOnce(new Error('presign failed'));

    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: `${uuid}.md`, url: '' })
    );
    const root = renderer.root;

    await flushAsync();

    await press(first(pressableByLabel(root, `Preview ${uuid}.md`)));

    expect(toastMock.error).toHaveBeenCalledWith('Could not load this file. Try again.', undefined);
    expect(announceForA11y).toHaveBeenCalledWith('Could not load this file. Try again.');
    expect(findByType(root, 'BottomSheet')).toHaveLength(0);

    await flushAsync();

    await press(first(pressableByLabel(root, `Preview ${uuid}.md`)));
    await flushAsync();

    const markdown = findByType(root, 'ChatMarkdownText');
    expect(markdown).toHaveLength(1);
    expect(markdown[0]?.props.value).toBe('# Attachment');

    await unmount(renderer);
  });

  it('presigns an image attachment and renders the inline image', async () => {
    const uuid = '33333333-3333-4333-8333-333333333333';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.png`,
      mime: 'image/png',
      filename: `${uuid}.png`,
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: `${uuid}.png`, url: '' })
    );
    const root = renderer.root;

    await flushAsync();

    const image = findByType(root, 'Image')[0];
    if (!image) {
      throw new Error('image not found');
    }
    expect(image.props.source).toEqual({ uri: `${R2_URL}/signed` });
    expect(image.props.transition).toBe(0);

    await press(first(pressableByLabel(root, `Open ${uuid}.png full screen`)));

    const viewers = findByType(root, 'ImageViewer');
    expect(viewers).toHaveLength(1);
    expect(viewers[0]?.props).toMatchObject({ visible: true, uri: `${R2_URL}/signed` });

    await unmount(renderer);
  });

  it('reuses the cached presigned URL after an unmount and remount', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Attachment');
    const uuid = '77777777-7777-4777-8777-777777777777';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
    });

    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: `${uuid}.md`, url: '' })
    );
    await flushAsync();

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);

    await unmount(renderer);

    const remounted = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: `${uuid}.md`, url: '' })
    );
    await flushAsync();

    expect(getAttachmentDownloadUrlMutate).toHaveBeenCalledTimes(1);

    await press(first(pressableByLabel(remounted.root, `Preview ${uuid}.md`)));
    await flushAsync();

    const markdown = findByType(remounted.root, 'ChatMarkdownText');
    expect(markdown).toHaveLength(1);
    expect(markdown[0]?.props.value).toBe('# Attachment');

    await unmount(remounted);
  });

  it('retries the presign after an image presign failure', async () => {
    const uuid = '88888888-8888-4888-8888-888888888888';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.png`,
      mime: 'image/png',
      filename: `${uuid}.png`,
    });
    getAttachmentDownloadUrlMutate.mockRejectedValueOnce(new Error('presign failed'));

    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: `${uuid}.png`, url: '' })
    );
    const root = renderer.root;

    await flushAsync();

    expect(pressableByLabel(root, 'Image unavailable, retry loading')).toHaveLength(1);
    expect(texts(root)).toContain('Image unavailable');

    await press(first(pressableByLabel(root, 'Image unavailable, retry loading')));
    await flushAsync();

    const image = findByType(root, 'Image')[0];
    if (!image) {
      throw new Error('image not found');
    }
    expect(image.props.source).toEqual({ uri: `${R2_URL}/signed` });

    await unmount(renderer);
  });

  it('toasts "Preview unavailable" for a part with no URL and no cache entry', async () => {
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url: '' })
    );
    const root = renderer.root;

    await flushAsync();

    await press(first(pressableByLabel(root, 'Open report.pdf')));

    expect(toastMock.error).toHaveBeenCalledWith('Preview unavailable', undefined);
    expect(announceForA11y).toHaveBeenCalledWith('Preview unavailable');
    expect(getAttachmentDownloadUrlMutate).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('re-presigns on modal Retry after a download failure', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Attachment');
    const uuid = '44444444-4444-4444-8444-444444444444';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
    });
    shareRemoteFileMock.downloadRemoteFile.mockRejectedValueOnce(new Error('R2 404'));

    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: `${uuid}.md`, url: '' })
    );
    const root = renderer.root;

    await flushAsync();

    await press(first(pressableByLabel(root, `Preview ${uuid}.md`)));
    await flushAsync();

    expect(texts(root)).toContain('Could not load this file.');
    const retryButtons = pressableByLabel(root, 'Retry loading file');
    expect(retryButtons).toHaveLength(1);

    const callsBefore = getAttachmentDownloadUrlMutate.mock.calls.length;
    await press(first(retryButtons));
    await flushAsync();

    expect(getAttachmentDownloadUrlMutate.mock.calls.length).toBe(callsBefore + 1);

    const markdown = findByType(root, 'ChatMarkdownText');
    expect(markdown).toHaveLength(1);
    expect(markdown[0]?.props.value).toBe('# Attachment');

    await unmount(renderer);
  });

  it('shows "This file is empty." for an empty markdown attachment', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('');
    const uuid = '55555555-5555-4555-8555-555555555555';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: `${uuid}.md`, url: '' })
    );
    const root = renderer.root;

    await flushAsync();

    await press(first(pressableByLabel(root, `Preview ${uuid}.md`)));
    await flushAsync();

    expect(texts(root)).toContain('This file is empty.');

    await unmount(renderer);
  });

  it('re-presigns on image retry when the cache entry carries an attachment ref', async () => {
    const uuid = '99999999-9999-4999-8999-999999999999';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.png`,
      mime: 'image/png',
      filename: `${uuid}.png`,
    });
    overwriteFilePartCacheEntry('part-1', {
      url: `${R2_URL}/signed`,
      mime: 'image/png',
      filename: `${uuid}.png`,
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: `${uuid}.png`, url: '' })
    );
    const root = renderer.root;

    const image = findByType(root, 'Image')[0];
    if (!image) {
      throw new Error('image not found');
    }
    await act(async () => {
      await Promise.resolve();
      (image.props.onError as () => void)();
    });

    expect(pressableByLabel(root, 'Image unavailable, retry loading')).toHaveLength(1);

    const callsBefore = getAttachmentDownloadUrlMutate.mock.calls.length;
    await press(first(pressableByLabel(root, 'Image unavailable, retry loading')));
    await flushAsync();

    expect(getAttachmentDownloadUrlMutate.mock.calls.length).toBe(callsBefore + 1);
    expect(pressableByLabel(root, 'Image unavailable, retry loading')).toHaveLength(0);
    const reRendered = findByType(root, 'Image')[0];
    expect(reRendered?.props.source).toEqual({ uri: `${R2_URL}/signed` });

    await unmount(renderer);
  });

  it('re-renders the same URL on image retry when there is no attachment ref', async () => {
    cacheFilePart('part-1', {
      url: 'data:image/png;base64,QUJD',
      mime: 'image/png',
      filename: 'shot.png',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'image/png', filename: 'shot.png', url: '' })
    );
    const root = renderer.root;

    const image = findByType(root, 'Image')[0];
    if (!image) {
      throw new Error('image not found');
    }
    expect(image.props.source).toEqual({
      uri: 'file:///cache/session-file-parts/part-1-w1-shot.png',
    });

    await act(async () => {
      await Promise.resolve();
      (image.props.onError as () => void)();
    });

    expect(pressableByLabel(root, 'Image unavailable, retry loading')).toHaveLength(1);

    await press(first(pressableByLabel(root, 'Image unavailable, retry loading')));
    await flushAsync();

    expect(getAttachmentDownloadUrlMutate).not.toHaveBeenCalled();
    expect(pressableByLabel(root, 'Image unavailable, retry loading')).toHaveLength(0);
    const reRendered = findByType(root, 'Image')[0];
    expect(reRendered?.props.source).toEqual({
      uri: 'file:///cache/session-file-parts/part-1-w1-shot.png',
    });

    await unmount(renderer);
  });

  it('toasts when a markdown tap during the presign is followed by a presign failure', async () => {
    const uuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    cacheFilePart('part-1', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
    });
    const presignHolder: { reject?: (error: Error) => void } = {};
    getAttachmentDownloadUrlMutate.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        presignHolder.reject = reject;
      })
    );

    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: `${uuid}.md`, url: '' })
    );
    const root = renderer.root;

    await press(first(pressableByLabel(root, `Preview ${uuid}.md`)));
    expect(findByType(root, 'BottomSheet')).toHaveLength(0);

    await act(async () => {
      presignHolder.reject?.(new Error('presign failed'));
      await Promise.resolve();
    });
    await flushAsync();

    expect(toastMock.error).toHaveBeenCalledWith('Could not load this file. Try again.', undefined);
    expect(announceForA11y).toHaveBeenCalledWith('Could not load this file. Try again.');
    expect(findByType(root, 'BottomSheet')).toHaveLength(0);

    await unmount(renderer);
  });

  it('drops a data: share and deletes its cache copy when the auth epoch changes during the write', async () => {
    const write = Promise.withResolvers<undefined>();
    const deleteSpy = vi.fn();
    expoFileSystemMock.File.mockImplementationOnce(function FilePending(
      directoryOrUri: unknown,
      filename?: string
    ) {
      const instance = {
        uri:
          typeof directoryOrUri === 'string'
            ? directoryOrUri
            : `file:///cache/session-file-parts/${filename}`,
        exists: true,
        write: vi.fn(() => write.promise),
        writeSync: vi.fn(),
        text: vi.fn().mockResolvedValue('stale body'),
        canPreview: vi.fn(() => Promise.resolve(true)),
        preview: vi.fn(() => Promise.resolve()),
        copy: vi.fn(() => Promise.resolve()),
        extension: '.pdf',
        delete: deleteSpy,
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });
    const url = 'data:application/pdf;base64,QUJD';
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url })
    );

    await press(first(pressableByLabel(renderer.root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await act(async () => {
      bumpAuthEpoch();
      write.resolve(undefined);
      await Promise.resolve();
    });
    await flushAsync();

    expect(shareRemoteFileMock.shareLocalFile).not.toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalled();
    expect(tempFileMock.registerTempFile).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('drops a data: share and deletes its cache copy when the cache clears during the write', async () => {
    const write = Promise.withResolvers<undefined>();
    const deleteSpy = vi.fn();
    expoFileSystemMock.File.mockImplementationOnce(function FilePendingClear(
      directoryOrUri: unknown,
      filename?: string
    ) {
      const instance = {
        uri:
          typeof directoryOrUri === 'string'
            ? directoryOrUri
            : `file:///cache/session-file-parts/${filename}`,
        exists: true,
        write: vi.fn(() => write.promise),
        writeSync: vi.fn(),
        text: vi.fn().mockResolvedValue('stale body'),
        canPreview: vi.fn(() => Promise.resolve(true)),
        preview: vi.fn(() => Promise.resolve()),
        copy: vi.fn(() => Promise.resolve()),
        extension: '.pdf',
        delete: deleteSpy,
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });
    const url = 'data:application/pdf;base64,QUJD';
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url })
    );

    await press(first(pressableByLabel(renderer.root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await act(async () => {
      clearFilePartCache();
      write.resolve(undefined);
      await Promise.resolve();
    });
    await flushAsync();

    expect(shareRemoteFileMock.shareLocalFile).not.toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalled();
    expect(tempFileMock.registerTempFile).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('drops a remote share and cleans up its downloaded copy and cache directory when the cache clears during download', async () => {
    const download = Promise.withResolvers<{ uri: string; delete: () => void }>();
    const deleteSpy = vi.fn();
    shareRemoteFileMock.downloadRemoteFile.mockReturnValueOnce(download.promise);
    const url = `${R2_URL}/report.pdf`;
    cacheFilePart('part-1', {
      url,
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url: '' })
    );

    await press(first(pressableByLabel(renderer.root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await vi.waitFor(() => {
      expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalled();
    });
    await act(async () => {
      clearFilePartCache();
      download.resolve({
        uri: 'file:///cache/session-file-parts/stale-report.pdf',
        delete: () => {
          deleteSpy();
        },
      });
      await Promise.resolve();
    });
    await flushAsync();

    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.shareLocalFile).not.toHaveBeenCalled();
    expect(tempFileMock.registerTempFile).not.toHaveBeenCalled();
    expect(expoFileSystemMock.directoryDelete).toHaveBeenCalledTimes(2);
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('drops a data: share and deletes its cache copy while a sign-out is pending', async () => {
    const write = Promise.withResolvers<undefined>();
    const deleteSpy = vi.fn();
    expoFileSystemMock.File.mockImplementationOnce(function FilePendingSignOut(
      directoryOrUri: unknown,
      filename?: string
    ) {
      const instance = {
        uri:
          typeof directoryOrUri === 'string'
            ? directoryOrUri
            : `file:///cache/session-file-parts/${filename}`,
        exists: true,
        write: vi.fn(() => write.promise),
        writeSync: vi.fn(),
        text: vi.fn().mockResolvedValue('stale body'),
        canPreview: vi.fn(() => Promise.resolve(true)),
        preview: vi.fn(() => Promise.resolve()),
        copy: vi.fn(() => Promise.resolve()),
        extension: '.pdf',
        delete: deleteSpy,
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });
    const url = 'data:application/pdf;base64,QUJD';
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url })
    );

    await press(first(pressableByLabel(renderer.root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await act(async () => {
      setSignOutActive(true);
      write.resolve(undefined);
      await Promise.resolve();
    });
    await flushAsync();

    expect(shareRemoteFileMock.shareLocalFile).not.toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalled();
    expect(tempFileMock.registerTempFile).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('keeps a materialized data: share copy when the auth epoch changes during sharing', async () => {
    const share = Promise.withResolvers<undefined>();
    shareRemoteFileMock.shareLocalFile.mockReturnValueOnce(share.promise);
    const deleteSpy = vi.fn();
    expoFileSystemMock.File.mockImplementationOnce(function FileForShare(
      directoryOrUri: unknown,
      filename?: string
    ) {
      const instance = {
        uri:
          typeof directoryOrUri === 'string'
            ? directoryOrUri
            : `file:///cache/session-file-parts/${filename}`,
        exists: true,
        write: vi.fn().mockResolvedValue(undefined),
        writeSync: vi.fn(),
        text: vi.fn().mockResolvedValue('stale body'),
        canPreview: vi.fn(() => Promise.resolve(true)),
        preview: vi.fn(() => Promise.resolve()),
        copy: vi.fn(() => Promise.resolve()),
        extension: '.pdf',
        delete: deleteSpy,
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });
    const url = 'data:application/pdf;base64,QUJD';
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url })
    );

    await press(first(pressableByLabel(renderer.root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await flushAsync();
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledTimes(1);

    await act(async () => {
      bumpAuthEpoch();
      share.resolve(undefined);
      await Promise.resolve();
    });
    await flushAsync();

    expect(deleteSpy).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('keeps a completed remote share copy and registers it for the reaper when the auth epoch changes during sharing', async () => {
    const share = Promise.withResolvers<undefined>();
    shareRemoteFileMock.shareLocalFile.mockReturnValueOnce(share.promise);
    const deleteSpy = vi.fn();
    const downloadedUri = 'file:///cache/session-file-parts/part-1-report-share.pdf';
    shareRemoteFileMock.downloadRemoteFile.mockReturnValueOnce({
      uri: downloadedUri,
      delete: deleteSpy,
    });
    const url = `${R2_URL}/report.pdf`;
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url })
    );

    await press(first(pressableByLabel(renderer.root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await flushAsync();
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledTimes(1);

    await act(async () => {
      bumpAuthEpoch();
      share.resolve(undefined);
      await Promise.resolve();
    });
    await flushAsync();

    expect(deleteSpy).not.toHaveBeenCalled();
    expect(tempFileMock.registerTempFile).toHaveBeenCalledWith(downloadedUri);
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('clears the chip busy state when a share settles after a reverted sign-out', async () => {
    const share = Promise.withResolvers<undefined>();
    shareRemoteFileMock.shareLocalFile.mockReturnValueOnce(share.promise);
    const url = 'data:application/pdf;base64,QUJD';
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url })
    );

    await press(first(pressableByLabel(renderer.root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await flushAsync();
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledTimes(1);

    await act(async () => {
      setSignOutActive(true);
      share.resolve(undefined);
      await Promise.resolve();
    });
    await act(async () => {
      setSignOutActive(false);
      await Promise.resolve();
    });
    await flushAsync();

    expect(first(pressableByLabel(renderer.root, 'Open report.pdf')).props.disabled).toBe(false);
    expect(findByType(renderer.root, 'ActivityIndicator')).toHaveLength(0);

    await unmount(renderer);
  });

  it('drops a stale remote text preview and deletes its copy when the auth epoch changes during download', async () => {
    const download = Promise.withResolvers<{
      uri: string;
      delete: () => void;
    }>();
    const deleteSpy = vi.fn();
    shareRemoteFileMock.downloadRemoteFile.mockReturnValueOnce(download.promise);
    expoFileSystemMock.fileText.mockResolvedValue('stale body');
    const url = `${R2_URL}/readme.md`;
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url })
    );

    await press(first(pressableByLabel(renderer.root, 'Preview readme.md')));
    await act(async () => {
      bumpAuthEpoch();
      download.resolve({
        uri: 'file:///cache/session-file-parts/part-1-readme.md',
        delete: () => {
          deleteSpy();
        },
      });
      await Promise.resolve();
    });
    await flushAsync();

    expect(deleteSpy).toHaveBeenCalled();
    expect(tempFileMock.registerTempFile).not.toHaveBeenCalled();
    expect(findByType(renderer.root, 'ChatMarkdownText')).toHaveLength(0);
    expect(texts(renderer.root)).not.toContain('stale body');
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('drops a remote text preview and deletes its copy while a sign-out is pending', async () => {
    const download = Promise.withResolvers<{
      uri: string;
      delete: () => void;
    }>();
    const deleteSpy = vi.fn();
    shareRemoteFileMock.downloadRemoteFile.mockReturnValueOnce(download.promise);
    expoFileSystemMock.fileText.mockResolvedValue('stale body');
    const url = `${R2_URL}/readme.md`;
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url })
    );

    await press(first(pressableByLabel(renderer.root, 'Preview readme.md')));
    await act(async () => {
      setSignOutActive(true);
      download.resolve({
        uri: 'file:///cache/session-file-parts/part-1-readme.md',
        delete: () => {
          deleteSpy();
        },
      });
      await Promise.resolve();
    });
    await flushAsync();

    expect(deleteSpy).toHaveBeenCalled();
    expect(tempFileMock.registerTempFile).not.toHaveBeenCalled();
    expect(findByType(renderer.root, 'ChatMarkdownText')).toHaveLength(0);
    expect(texts(renderer.root)).not.toContain('stale body');
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('ignores an action-sheet selection that lands after the auth epoch changes', async () => {
    const url = 'data:application/pdf;base64,QUJD';
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url })
    );

    await press(first(pressableByLabel(renderer.root, 'Open report.pdf')));
    expect(showActionSheetWithOptions).toHaveBeenCalledTimes(1);
    await act(async () => {
      bumpAuthEpoch();
      actionSheetCallback()(2);
      await Promise.resolve();
    });
    await flushAsync();

    expect(shareRemoteFileMock.shareLocalFile).not.toHaveBeenCalled();
    expect(shareRemoteFileMock.downloadRemoteFile).not.toHaveBeenCalled();
    expect(findByType(renderer.root, 'BottomSheet')).toHaveLength(0);
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('drops a share error that lands after the auth epoch changes', async () => {
    const url = `${R2_URL}/report.pdf`;
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url })
    );
    const shareHolder: { reject?: (error: Error) => void } = {};
    shareRemoteFileMock.shareLocalFile.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        shareHolder.reject = reject;
      })
    );

    await press(first(pressableByLabel(renderer.root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await act(async () => {
      bumpAuthEpoch();
      shareHolder.reject?.(new Error('boom'));
      await Promise.resolve();
    });
    await flushAsync();

    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('deletes a partially written cache file when the auth epoch changes before the write rejects', async () => {
    const write = Promise.withResolvers<undefined>();
    const deleteSpy = vi.fn();
    expoFileSystemMock.File.mockImplementationOnce(function FilePendingReject(
      directoryOrUri: unknown,
      filename?: string
    ) {
      const instance = {
        uri:
          typeof directoryOrUri === 'string'
            ? directoryOrUri
            : `file:///cache/session-file-parts/${filename}`,
        exists: true,
        write: vi.fn(() => write.promise),
        writeSync: vi.fn(),
        text: vi.fn().mockResolvedValue('stale body'),
        canPreview: vi.fn(() => Promise.resolve(true)),
        preview: vi.fn(() => Promise.resolve()),
        copy: vi.fn(() => Promise.resolve()),
        extension: '.pdf',
        delete: deleteSpy,
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });
    const url = 'data:application/pdf;base64,QUJD';
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'application/pdf', filename: 'report.pdf', url })
    );

    await press(first(pressableByLabel(renderer.root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await act(async () => {
      bumpAuthEpoch();
      write.reject(new Error('disk full'));
      await Promise.resolve();
    });
    await flushAsync();

    expect(shareRemoteFileMock.shareLocalFile).not.toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  it('keeps the new session copy when a stale data: share for the same part settles after sign-out and sign-in', async () => {
    const firstWrite = Promise.withResolvers<undefined>();
    const disk = new Map<string, { exists: boolean }>();
    const fileUris: string[] = [];

    function trackedFile(
      directoryOrUri: unknown,
      filename: string | undefined,
      write: () => Promise<void>
    ) {
      const uri =
        typeof directoryOrUri === 'string'
          ? directoryOrUri
          : `file:///cache/session-file-parts/${filename}`;
      const record = disk.get(uri) ?? { exists: true };
      record.exists = true;
      disk.set(uri, record);
      fileUris.push(uri);
      const instance = {
        uri,
        exists: true,
        write: vi.fn(write),
        writeSync: vi.fn(),
        text: vi.fn().mockResolvedValue('stale body'),
        canPreview: vi.fn(() => Promise.resolve(true)),
        preview: vi.fn(() => Promise.resolve()),
        copy: vi.fn(() => Promise.resolve()),
        extension: '.pdf',
        delete: vi.fn(() => {
          const current = disk.get(uri);
          if (current) {
            current.exists = false;
          }
        }),
        filename,
      };
      fileInstances.push(instance);
      return instance;
    }

    expoFileSystemMock.File.mockImplementationOnce(function FileFirstOperation(
      directoryOrUri: unknown,
      filename?: string
    ) {
      return trackedFile(directoryOrUri, filename, () => firstWrite.promise);
    });
    expoFileSystemMock.File.mockImplementationOnce(function FileSecondOperation(
      directoryOrUri: unknown,
      filename?: string
    ) {
      return trackedFile(directoryOrUri, filename, () => Promise.resolve());
    });

    const part = makeFilePart({
      id: 'part-1',
      mime: 'application/pdf',
      filename: 'report.pdf',
      url: 'data:application/pdf;base64,QUJD',
    });
    const firstRenderer = await mount(part);
    await press(first(pressableByLabel(firstRenderer.root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    const staleUri = fileUris[0];
    expect(staleUri).toBeDefined();

    // Sign out, then sign back in before the previous session's write lands.
    bumpAuthEpoch();
    bumpAuthEpoch();
    // The action sheet helper reads the first recorded invocation.
    showActionSheetWithOptions.mockClear();

    const secondRenderer = await mount(part);
    await press(first(pressableByLabel(secondRenderer.root, 'Open report.pdf')));
    await selectActionSheetOption('Open in external app');
    await flushAsync();
    const sharedUri = shareRemoteFileMock.shareLocalFile.mock.calls[0]?.[0] as string | undefined;
    expect(sharedUri).toBeDefined();
    expect(sharedUri).not.toBe(staleUri);
    expect(disk.get(sharedUri as string)?.exists).toBe(true);

    await act(async () => {
      firstWrite.resolve(undefined);
      await Promise.resolve();
    });
    await flushAsync();

    expect(disk.get(staleUri as string)?.exists).toBe(false);
    expect(disk.get(sharedUri as string)?.exists).toBe(true);
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledTimes(1);
    expect(shareRemoteFileMock.shareLocalFile).toHaveBeenCalledWith(sharedUri, {
      mimeType: 'application/pdf',
    });
    expect(toastMock.error).not.toHaveBeenCalled();

    await unmount(secondRenderer);
    await unmount(firstRenderer);
  });

  it('registers direct data: preview copies with the temp file registry', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Data');
    const renderer = await mount(
      makeFilePart({
        id: 'part-1',
        mime: 'text/markdown',
        filename: 'readme.md',
        url: 'data:text/markdown;base64,QUJD',
      })
    );

    await press(first(pressableByLabel(renderer.root, 'Preview readme.md')));
    await flushAsync();

    expect(first(findByType(renderer.root, 'ChatMarkdownText')).props.value).toBe('# Data');
    expect(tempFileMock.registerTempFile).toHaveBeenCalledTimes(1);
    expect(tempFileMock.registerTempFile.mock.calls[0]?.[0]).toMatch(
      /^file:.*part-1-\d+-readme\.md$/
    );

    await unmount(renderer);
  });

  it('reuses a cached remote preview copy across repeated opens and URL renewals', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Cached body');
    const part = makeFilePart({
      id: 'part-1',
      mime: 'text/markdown',
      filename: 'readme.md',
      url: 'https://example.test/bundle/readme.md?signature=first',
    });
    const firstRenderer = await mount(part);

    await press(first(pressableByLabel(firstRenderer.root, 'Preview readme.md')));
    await flushAsync();

    expect(first(findByType(firstRenderer.root, 'ChatMarkdownText')).props.value).toBe(
      '# Cached body'
    );
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(1);
    const downloaded = shareRemoteFileMock.downloadRemoteFile.mock.results[0]?.value as
      | { uri: string }
      | undefined;
    expect(downloaded?.uri).toBeDefined();
    const downloadedUri = downloaded?.uri as string;
    expect(tempFileMock.registerTempFile).toHaveBeenCalledWith(downloadedUri);
    await unmount(firstRenderer);

    const renewedRenderer = await mount({
      ...part,
      url: 'https://example.test/bundle/readme.md?signature=second',
    });
    await press(first(pressableByLabel(renewedRenderer.root, 'Preview readme.md')));
    await flushAsync();

    expect(first(findByType(renewedRenderer.root, 'ChatMarkdownText')).props.value).toBe(
      '# Cached body'
    );
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(tempFileMock.registerTempFile).toHaveBeenCalledTimes(2);
    expect(tempFileMock.registerTempFile).toHaveBeenLastCalledWith(downloadedUri);

    await unmount(renewedRenderer);
  });

  it('falls back to downloading when the cached remote preview copy is missing', async () => {
    expoFileSystemMock.fileText.mockResolvedValueOnce('# First').mockResolvedValueOnce('# Second');
    const part = makeFilePart({
      id: 'part-1',
      mime: 'text/markdown',
      filename: 'readme.md',
      url: 'https://example.test/bundle/missing.md',
    });
    const firstRenderer = await mount(part);
    await press(first(pressableByLabel(firstRenderer.root, 'Preview readme.md')));
    await flushAsync();
    expect(first(findByType(firstRenderer.root, 'ChatMarkdownText')).props.value).toBe('# First');
    await unmount(firstRenderer);

    expoFileSystemMock.previewBehavior.exists = false;
    const secondRenderer = await mount(part);
    await press(first(pressableByLabel(secondRenderer.root, 'Preview readme.md')));
    await flushAsync();

    expect(first(findByType(secondRenderer.root, 'ChatMarkdownText')).props.value).toBe('# Second');
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(2);

    await unmount(secondRenderer);
  });

  it('falls back to downloading when the cached remote preview copy is unreadable', async () => {
    expoFileSystemMock.fileText
      .mockResolvedValueOnce('# First')
      .mockRejectedValueOnce(new Error('unreadable'))
      .mockResolvedValueOnce('# Second');
    const part = makeFilePart({
      id: 'part-1',
      mime: 'text/markdown',
      filename: 'readme.md',
      url: 'https://example.test/bundle/unreadable.md',
    });
    const firstRenderer = await mount(part);
    await press(first(pressableByLabel(firstRenderer.root, 'Preview readme.md')));
    await flushAsync();
    expect(first(findByType(firstRenderer.root, 'ChatMarkdownText')).props.value).toBe('# First');
    await unmount(firstRenderer);

    const secondRenderer = await mount(part);
    await press(first(pressableByLabel(secondRenderer.root, 'Preview readme.md')));
    await flushAsync();

    expect(first(findByType(secondRenderer.root, 'ChatMarkdownText')).props.value).toBe('# Second');
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(2);

    await unmount(secondRenderer);
  });

  it('isolates untrusted public transcript preview copies with a separate download filename', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Shared');
    const part = makeFilePart({
      id: 'part-1',
      mime: 'text/markdown',
      filename: 'shared.md',
      url: 'https://example.test/bundle/shared.md',
    });
    const trustedRenderer = await mount(part);
    await press(first(pressableByLabel(trustedRenderer.root, 'Preview shared.md')));
    await flushAsync();
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(1);
    const trustedArgs = shareRemoteFileMock.downloadRemoteFile.mock.calls[0]?.[0] as {
      cacheFilename: string;
    };
    expect(trustedArgs.cacheFilename).not.toMatch(/^public-/);
    await unmount(trustedRenderer);

    const untrustedRenderer = await mount(part, undefined, true);
    await press(first(pressableByLabel(untrustedRenderer.root, 'Preview shared.md')));
    await flushAsync();

    expect(first(findByType(untrustedRenderer.root, 'ChatMarkdownText')).props.value).toBe(
      '# Shared'
    );
    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(2);
    const untrustedArgs = shareRemoteFileMock.downloadRemoteFile.mock.calls[1]?.[0] as {
      cacheFilename: string;
    };
    expect(untrustedArgs.cacheFilename).toMatch(/^public-part-1-\d+-[0-9a-f]{16}-shared\.md$/);
    expect(untrustedArgs.cacheFilename).not.toBe(trustedArgs.cacheFilename);

    await unmount(untrustedRenderer);
  });

  it('downloads distinct canonical URLs for the same part into different cache files', async () => {
    expoFileSystemMock.fileText.mockResolvedValue('# Body');
    const firstRenderer = await mount(
      makeFilePart({
        id: 'part-1',
        mime: 'text/markdown',
        filename: 'readme.md',
        url: 'https://example.test/bundle/first.md',
      })
    );
    await press(first(pressableByLabel(firstRenderer.root, 'Preview readme.md')));
    await flushAsync();
    await unmount(firstRenderer);

    const secondRenderer = await mount(
      makeFilePart({
        id: 'part-1',
        mime: 'text/markdown',
        filename: 'readme.md',
        url: 'https://example.test/bundle/second.md',
      })
    );
    await press(first(pressableByLabel(secondRenderer.root, 'Preview readme.md')));
    await flushAsync();

    expect(shareRemoteFileMock.downloadRemoteFile).toHaveBeenCalledTimes(2);
    const firstArgs = shareRemoteFileMock.downloadRemoteFile.mock.calls[0]?.[0] as {
      cacheFilename: string;
    };
    const secondArgs = shareRemoteFileMock.downloadRemoteFile.mock.calls[1]?.[0] as {
      cacheFilename: string;
    };
    expect(firstArgs.cacheFilename).toBeDefined();
    expect(secondArgs.cacheFilename).toBeDefined();
    expect(secondArgs.cacheFilename).not.toBe(firstArgs.cacheFilename);

    await unmount(secondRenderer);
  });
});

describe('FilePartRenderer preview sheet surface', () => {
  async function openMarkdownPreview(): Promise<TestRenderer.ReactTestRenderer> {
    expoFileSystemMock.fileText.mockResolvedValue('# Hello');
    cacheFilePart('part-1', {
      url: 'data:text/markdown;base64,QUJD',
      mime: 'text/markdown',
      filename: 'readme.md',
    });
    const renderer = await mount(
      makeFilePart({ id: 'part-1', mime: 'text/markdown', filename: 'readme.md', url: '' })
    );
    await press(first(pressableByLabel(renderer.root, 'Preview readme.md')));
    await flushAsync();
    return renderer;
  }

  it('renders the native full-window sheet on iOS', async () => {
    const renderer = await openMarkdownPreview();

    const sheets = findByType(renderer.root, 'BottomSheet');
    expect(sheets).toHaveLength(1);
    expect(sheets[0]?.props.snapPoints).toEqual(['100%']);
    expect(sheets[0]?.props.handleComponent).toBeNull();
    expect(sheets[0]?.props.index).toBe(0);
    const surface = findByTestID(renderer.root, 'session-page-sheet-surface');
    expect(surface).toHaveLength(1);
    // iOS presents the sheet below the status bar, so the surface pads nothing.
    expect(surface[0]?.props.style).toEqual({ paddingTop: 0 });

    await unmount(renderer);
  });

  it('sizes the preview ScrollView to fill the sheet surface with flex-1', async () => {
    const renderer = await openMarkdownPreview();

    const scrollViews = findByType(renderer.root, 'ScrollView');
    expect(scrollViews).toHaveLength(1);
    expect(scrollViews[0]?.props.className).toBe('flex-1');

    await unmount(renderer);
  });

  it('renders an opaque full-window sheet padded by the top inset on Android', async () => {
    reactNativeMock.Platform.OS = 'android';
    safeAreaMock.useSafeAreaInsets.mockReturnValue({ top: 24, bottom: 34 });

    const renderer = await openMarkdownPreview();

    const sheets = findByType(renderer.root, 'BottomSheet');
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

    await unmount(renderer);
  });

  it('closes the preview when the sheet is dismissed', async () => {
    reactNativeMock.Platform.OS = 'android';
    const renderer = await openMarkdownPreview();

    const sheet = findByType(renderer.root, 'BottomSheet')[0];
    if (!sheet) {
      throw new Error('BottomSheet not found');
    }
    await act(async () => {
      await Promise.resolve();
      (sheet.props.onClose as () => void)();
    });

    expect(findByType(renderer.root, 'BottomSheet')).toHaveLength(0);

    await unmount(renderer);
  });

  it('closes the preview when Done is pressed', async () => {
    const renderer = await openMarkdownPreview();

    const header = findByType(renderer.root, 'SheetHeader')[0];
    if (!header) {
      throw new Error('SheetHeader not found');
    }
    await act(async () => {
      await Promise.resolve();
      (header.props.onDone as () => void)();
    });

    expect(findByType(renderer.root, 'BottomSheet')).toHaveLength(0);

    await unmount(renderer);
  });
});

it('mounts projected native image/PDF results in the real file renderer and opens existing viewers', async () => {
  const imageURI = `media:${'a'.repeat(64)}`;
  const pdfURI = `media:${'b'.repeat(64)}`;
  const imageURL =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDXsAAAAASUVORK5CYII=';
  const pdfURL = 'data:application/pdf;base64,JVBERi0xLjcK';
  const state: NativeSessionState = {
    connection: 'connected',
    runnerConnected: true,
    session: {
      id: 'ses_native',
      origin: { directory: '/owned' },
      time: { created: 1, updated: 2 },
    },
    snapshot: { position: 2, revision: 2 },
    pending: { permissions: [], questions: [], unreadableQuestions: [], unreadablePermissions: [] },
    events: [],
    commands: {},
    assetURLs: {
      [kilo2AssetKey('msg_native_files_000000_file_0', imageURI, 'image/png')]: imageURL,
      [kilo2AssetKey('msg_native_files_000000_file_1', pdfURI, 'application/pdf')]: pdfURL,
    },
    messages: [
      {
        seq: 1,
        message: {
          id: 'msg_native_files',
          type: 'assistant',
          time: { created: 1, completed: 2 },
          content: [
            {
              type: 'tool',
              id: 'read-files',
              name: 'read',
              time: { created: 1, completed: 2 },
              state: {
                status: 'completed',
                input: { path: '/owned' },
                content: [
                  { type: 'file', uri: imageURI, mime: 'image/png', name: 'snapshot.png' },
                  { type: 'file', uri: pdfURI, mime: 'application/pdf', name: 'report.pdf' },
                ],
              },
            },
          ],
        },
      },
    ],
  };
  const files = readNativeConversation(state)
    .messages.flatMap(message => message.parts)
    .filter(part => part.type === 'file');
  expect(files).toHaveLength(2);
  const image = files.find(part => part.mime === 'image/png');
  const pdf = files.find(part => part.mime === 'application/pdf');
  if (!image || !pdf) {
    throw new Error('Native file results were not projected');
  }
  const imageRenderer = await mount(image);
  expect(first(findByType(imageRenderer.root, 'Image')).props.source).toEqual({ uri: imageURL });
  await press(first(pressableByLabel(imageRenderer.root, 'Open snapshot.png full screen')));
  expect(first(findByType(imageRenderer.root, 'ImageViewer')).props).toMatchObject({
    visible: true,
    uri: imageURL,
  });
  await unmount(imageRenderer);
  const pdfRenderer = await mount(pdf);
  await press(first(pressableByLabel(pdfRenderer.root, 'Open report.pdf')));
  await selectActionSheetOption('Preview report.pdf');
  await flushAsync();
  const written = fileInstances.find(instance => instance.filename?.endsWith('-report.pdf'));
  expect(written?.write).toHaveBeenCalledWith('JVBERi0xLjcK', { encoding: 'base64' });
  const previewed = fileInstances.find(instance => instance.canPreview.mock.calls.length > 0);
  expect(previewed?.canPreview).toHaveBeenCalledWith({ mimeType: 'application/pdf' });
  expect(previewed?.preview).toHaveBeenCalledWith({
    mimeType: 'application/pdf',
    title: 'report.pdf',
  });
  expect(getAttachmentDownloadUrlMutate).not.toHaveBeenCalled();
  expect(shareRemoteFileMock.downloadRemoteFile).not.toHaveBeenCalled();
  expect(toastMock.error).not.toHaveBeenCalled();
  await unmount(pdfRenderer);
});
