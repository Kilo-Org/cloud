/* eslint-disable max-lines -- one mounted chip suite: the share contract, the pending placeholder frame, and the failure toasts share one harness */
import '@/i18n';
import { type FilePart, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { toast } from 'sonner-native';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { announceForA11y } from '@/lib/a11y/announce';
import { getShareFailureKind, shareLocalFile } from '@/lib/share-remote-file';

import { ToolCardFileAttachments } from './tool-card-file-attachments';
import { ToolAttachmentSessionContext } from './tool-attachment-session-context';
import { __resetToolCardImageCacheForTests, cacheToolAttachment } from './tool-card-image-cache';

type FileInstance = {
  exists: boolean;
  uri: string;
  write: (content: string) => Promise<void>;
  move: (destination: unknown, options?: { overwrite?: boolean }) => Promise<void>;
  delete?: () => void;
  filename: string;
  directory?: { name?: string };
};

const fileInstances: FileInstance[] = [];

const expoFileSystemMock = vi.hoisted(() => {
  const directoryCreate = vi.fn();
  const Directory = vi.fn(function DirectoryMock(_base: unknown, name: string) {
    return {
      name,
      create: directoryCreate,
    };
  });
  const File = vi.fn(function FileMock(
    directory: { name?: string },
    filename: string
  ): FileInstance {
    const instance: FileInstance = {
      exists: false,
      uri: `file:///cache/tool-card-images/${filename}`,
      write: vi.fn(() => Promise.resolve()),
      move: vi.fn(() => Promise.resolve()),
      delete: vi.fn(() => undefined),
      filename,
      directory,
    };
    fileInstances.push(instance);
    return instance;
  });
  return {
    Directory,
    File,
    Paths: { cache: 'file:///cache' },
    directoryCreate,
    /** Queue the final-name + `<final>.tmp-<n>` pair a write attempt builds;
     *  the awaited write runs on the temp instance. */
    mockPendingWrite(write: () => Promise<void>): void {
      const factory = File.getMockImplementation();
      File.mockImplementationOnce(function FilePending(
        directory: { name?: string },
        filename: string
      ) {
        const existing = factory?.(directory, filename) as FileInstance;
        File.mockImplementationOnce(function FileTemp(dir: { name?: string }, name: string) {
          const instance: FileInstance = {
            ...(factory?.(dir, name) as FileInstance),
            write: vi.fn(() => write()),
          };
          fileInstances.push(instance);
          return instance;
        });
        return existing;
      });
    },
  };
});

vi.mock('expo-file-system', () => ({
  Directory: expoFileSystemMock.Directory,
  File: expoFileSystemMock.File,
  Paths: expoFileSystemMock.Paths,
}));

vi.mock('@/lib/share-remote-file', () => ({
  SHARE_DOWNLOAD_MAX_BYTES: 25 * 1024 * 1024,
  shareLocalFile: vi.fn(async () => {
    await Promise.resolve();
  }),
  getShareFailureKind: vi.fn(() => 'general'),
  getSafeCacheFilename: ({ id, filename }: { id: string; filename: string }) => {
    const sanitized = filename.replaceAll(/[^a-zA-Z0-9._-]/g, '_');
    const [kind, sessionId, partId] = JSON.parse(id) as [string, string, string];
    const legacyPart = kind === 'file' ? `file-${partId}` : partId;
    const scoped = sessionId === 'session-1' ? legacyPart : `${sessionId}-${legacyPart}`;
    return `${scoped}-${sanitized}`;
  },
}));

vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View' }));
vi.mock('@/components/ui/icons', () => ({ FileIcon: 'FileIcon', Share2: 'Share2' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666666' }),
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/lib/a11y/announce', () => ({ announceForA11y: vi.fn() }));

function makeAttachment(id: string, mime: string, url: string): FilePart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'file',
    mime,
    url,
  };
}

const reportPdf: FilePart = {
  ...makeAttachment('att-1', 'application/pdf', ''),
  filename: 'report.pdf',
};
const notesTxt: FilePart = {
  ...makeAttachment('att-2', 'text/plain', ''),
  filename: 'notes.txt',
};

function makeToolPart(tool: string, attachments: FilePart[]): ToolPart {
  return {
    id: 'part-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool,
    state: {
      status: 'completed',
      input: { filePath: '/repo' },
      output: 'ok',
      title: tool,
      metadata: {},
      time: { start: 0, end: 1 },
      attachments,
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function flushCacheWrites(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(() => {
      resolve();
    }, 0);
  });
  await flushMicrotasks();
}

const TEST_SESSION = 'session-1';

async function seedFileCache(sessionId = TEST_SESSION): Promise<void> {
  cacheToolAttachment(sessionId, 'part-1', {
    mime: 'application/pdf',
    dataUrl: 'data:application/pdf;base64,QUJD',
    filename: 'report.pdf',
  });
  await flushCacheWrites();
}

beforeEach(() => {
  vi.clearAllMocks();
  fileInstances.length = 0;
  __resetToolCardImageCacheForTests();
});

async function mount(part: ToolPart): Promise<TestRenderer.ReactTestRenderer> {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  await act(async () => {
    await Promise.resolve();
    rendererRef.current = TestRenderer.create(
      createElement(
        ToolAttachmentSessionContext.Provider,
        { value: TEST_SESSION },
        createElement(ToolCardFileAttachments, { part })
      )
    );
  });
  const renderer = rendererRef.current;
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

function shareButtons(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'Pressable' &&
      node.props.accessibilityLabel === 'Share report.pdf'
  );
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

function frameClasses(node: TestRenderer.ReactTestInstance | undefined): string[] {
  return String(node?.props.className ?? '')
    .split(' ')
    .filter(Boolean);
}

async function pressShare(root: TestRenderer.ReactTestInstance): Promise<void> {
  const button = shareButtons(root)[0];
  if (!button) {
    throw new Error('share button not found');
  }
  await act(async () => {
    await Promise.resolve();
    (button.props.onPress as () => void)();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe('ToolCardFileAttachments mounted', () => {
  it('renders one chip for the first of two attachments and shares it once', async () => {
    await act(async () => {
      await seedFileCache();
    });
    const renderer = await mount(makeToolPart('send_file', [reportPdf, notesTxt]));
    const root = renderer.root;

    expect(texts(root).filter(text => text === 'report.pdf')).toHaveLength(1);
    expect(texts(root)).not.toContain('notes.txt');
    expect(shareButtons(root)).toHaveLength(1);

    await pressShare(root);

    expect(shareLocalFile).toHaveBeenCalledTimes(1);
    expect(shareLocalFile).toHaveBeenCalledWith(
      'file:///cache/tool-card-images/file-part-1-report.pdf',
      {
        mimeType: 'application/pdf',
      }
    );

    await unmount(renderer);
  });

  it('shares the file attachment URI when the same part also has an image attachment', async () => {
    cacheToolAttachment(TEST_SESSION, 'part-1', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,QUFB',
    });
    await flushCacheWrites();
    await seedFileCache();

    const imageAttachment = makeAttachment('att-image', 'image/png', '');
    const renderer = await mount(makeToolPart('send_file', [imageAttachment, reportPdf]));
    const root = renderer.root;

    expect(shareButtons(root)).toHaveLength(1);
    await pressShare(root);

    expect(shareLocalFile).toHaveBeenCalledWith(
      'file:///cache/tool-card-images/file-part-1-report.pdf',
      { mimeType: 'application/pdf' }
    );

    await unmount(renderer);
  });

  it('keeps the share control at the platform touch size without widening the icon', async () => {
    await act(async () => {
      await seedFileCache();
    });
    const renderer = await mount(makeToolPart('send_file', [reportPdf]));
    const root = renderer.root;

    const button = shareButtons(root)[0];
    const frame = frameClasses(button);
    // The control's own box is what a control-size audit measures, so it clears
    // the 28 dp floor on its own and the slop lifts the region to 44 dp.
    expect(frame).toContain('min-h-8');
    expect(frame).toContain('min-w-8');
    const slop = button?.props.hitSlop;
    expect(typeof slop).toBe('number');
    expect(28 + 2 * (slop as number)).toBeGreaterThanOrEqual(44);
    const [icon] = root.findAll(node => (node.type as string) === 'Share2');
    expect(icon?.props.size).toBe(16);

    await unmount(renderer);
  });

  it('reserves the share slot and reports busy while the cache write is pending', async () => {
    const write = Promise.withResolvers<undefined>();
    expoFileSystemMock.mockPendingWrite(() => write.promise);
    await seedFileCache();
    const renderer = await mount(makeToolPart('send_file', [reportPdf]));
    const root = renderer.root;

    expect(texts(root)).toContain('report.pdf');
    expect(texts(root)).not.toContain('File unavailable in this session.');
    expect(shareButtons(root)).toHaveLength(0);
    expect(
      root.findAll(
        node =>
          typeof node.type === 'string' &&
          (node.type as string) === 'View' &&
          (node.props.accessibilityState as { busy?: boolean } | undefined)?.busy === true
      )
    ).toHaveLength(1);
    expect(texts(root)).toContain('application/pdf');
    // The hidden control keeps its box, so the filename cannot re-truncate when
    // the write lands.
    expect(root.findAll(node => (node.type as string) === 'Share2')).toHaveLength(1);
    const placeholder = root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'View' &&
        String(node.props.className).includes('opacity-0')
    )[0];
    const placeholderFrame = frameClasses(placeholder).filter(clazz => clazz !== 'opacity-0');

    write.resolve(undefined);
    await act(async () => {
      await flushMicrotasks();
    });

    expect(shareButtons(root)).toHaveLength(1);
    expect(root.findAll(node => (node.type as string) === 'Share2')).toHaveLength(1);
    // Same frame in both states: the reserved box is the live control's box.
    const live = frameClasses(shareButtons(root)[0]).filter(clazz => clazz !== 'active:opacity-60');
    expect(placeholderFrame.length).toBeGreaterThan(0);
    expect(placeholderFrame).toEqual(live);

    await unmount(renderer);
  });

  it('shows one unavailable row and no share action when the cache is empty', async () => {
    const renderer = await mount(makeToolPart('send_file', [reportPdf, notesTxt]));
    const root = renderer.root;

    expect(shareButtons(root)).toHaveLength(0);
    // The row keeps its file identity: the filename is the title line and the
    // unavailable copy stands in for the mime subtitle, at the row's normal
    // icon size, so a missing cache entry does not look like a broken card.
    expect(texts(root).filter(text => text === 'report.pdf')).toHaveLength(1);
    expect(texts(root).filter(text => text === 'File unavailable in this session.')).toHaveLength(
      1
    );
    expect(texts(root)).not.toContain('application/pdf');
    const [icon] = root.findAll(node => (node.type as string) === 'FileIcon');
    expect(icon?.props.size).toBe(16);
    expect(root.findAll(node => (node.type as string) === 'Share2')).toHaveLength(0);

    await unmount(renderer);
  });

  it('does not expose another session cached file', async () => {
    await act(async () => {
      await seedFileCache('session-other');
    });
    const renderer = await mount(makeToolPart('send_file', [reportPdf]));
    const root = renderer.root;

    expect(shareButtons(root)).toHaveLength(0);
    expect(texts(root)).toContain('File unavailable in this session.');

    await unmount(renderer);
  });

  it('renders nothing for a read part with a non-image attachment', async () => {
    const renderer = await mount(makeToolPart('read', [reportPdf]));

    expect(renderer.toJSON()).toBeNull();

    await unmount(renderer);
  });

  it('flips the unavailable row to a chip when the cache write lands after mount', async () => {
    const renderer = await mount(makeToolPart('send_file', [reportPdf]));
    const root = renderer.root;

    expect(texts(root)).toContain('File unavailable in this session.');

    await act(async () => {
      await seedFileCache();
    });

    expect(texts(root)).not.toContain('File unavailable in this session.');
    expect(texts(root)).toContain('report.pdf');
    expect(shareButtons(root)).toHaveLength(1);

    await unmount(renderer);
  });

  it('toasts the typed share failure', async () => {
    await act(async () => {
      await seedFileCache();
    });
    const renderer = await mount(makeToolPart('send_file', [reportPdf]));
    const root = renderer.root;

    vi.mocked(shareLocalFile).mockRejectedValueOnce(new Error('network down'));
    vi.mocked(getShareFailureKind).mockReturnValueOnce('retry');

    await pressShare(root);

    expect(toast.error).toHaveBeenCalledWith('Failed to share file. Please try again.', undefined);
    expect(announceForA11y).toHaveBeenCalledWith('Failed to share file. Please try again.');

    await unmount(renderer);
  });

  it('toasts when sharing is unavailable on the device', async () => {
    await act(async () => {
      await seedFileCache();
    });
    const renderer = await mount(makeToolPart('send_file', [reportPdf]));
    const root = renderer.root;

    vi.mocked(shareLocalFile).mockRejectedValueOnce(new Error('boom'));
    vi.mocked(getShareFailureKind).mockReturnValueOnce('sharing-unavailable');

    await pressShare(root);

    expect(toast.error).toHaveBeenCalledWith(
      'File sharing is not available on this device.',
      undefined
    );
    expect(announceForA11y).toHaveBeenCalledWith('File sharing is not available on this device.');

    await unmount(renderer);
  });

  it('toasts that the file is gone when the server says the document is unavailable', async () => {
    await act(async () => {
      await seedFileCache();
    });
    const renderer = await mount(makeToolPart('send_file', [reportPdf]));
    const root = renderer.root;

    vi.mocked(shareLocalFile).mockRejectedValueOnce(new Error('boom'));
    vi.mocked(getShareFailureKind).mockReturnValueOnce('file-unavailable');

    await pressShare(root);

    expect(toast.error).toHaveBeenCalledWith(
      'This file is no longer available to download',
      undefined
    );
    expect(announceForA11y).toHaveBeenCalledWith('This file is no longer available to download');

    await unmount(renderer);
  });

  it('toasts a generic share failure', async () => {
    await act(async () => {
      await seedFileCache();
    });
    const renderer = await mount(makeToolPart('send_file', [reportPdf]));
    const root = renderer.root;

    vi.mocked(shareLocalFile).mockRejectedValueOnce(new Error('boom'));

    await pressShare(root);

    expect(toast.error).toHaveBeenCalledWith('Share failed', undefined);
    expect(announceForA11y).toHaveBeenCalledWith('Share failed');

    await unmount(renderer);
  });
});
