import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SSH_SFTP_TRANSFER_EVENT } from '@kilocode/app-shared/analytics';
import { toast } from 'sonner-native';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { captureEvent } from '@/lib/analytics/posthog';
import { shareLocalFile } from '@/lib/share-remote-file';
import { __resetTempFileRegistryForTests, isTempFileRegistered } from '@/lib/temp-file-registry';
import { fakeFs } from './fake-file-system.test-helpers';
import { MAX_IMAGE_PREVIEW_BYTES } from './paths';
import { downloadedFileUri, type SshTransfer, startDownload, startUpload } from './transfers';
import { pickDocuments } from './uploads';
import { useFileActions } from './use-file-actions';
import { type FilePreview } from '@/components/ssh/files/file-preview-sheet';

const announceForAccessibility = vi.hoisted(() => vi.fn());
const native = vi.hoisted(() => ({
  download: vi.fn<
    (
      ...args: [
        channel: string,
        remote: string,
        local: string,
        options?: {
          signal?: AbortSignal;
          onProgress?: (progress: { transferred: number; total: number | null }) => void;
        },
      ]
    ) => Promise<unknown>
  >(),
}));
vi.mock('../native', () => ({
  sshPackage: () => Promise.resolve(native),
  nativeErrorCode: () => 'Protocol',
}));

vi.mock('@/lib/analytics/posthog', () => ({ captureEvent: vi.fn() }));
vi.mock('expo-file-system', async () => {
  const { fakeFs: fake } = await import('./fake-file-system.test-helpers');
  return { Directory: fake.Directory, File: fake.File, Paths: fake.Paths };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({ AccessibilityInfo: { announceForAccessibility } }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/lib/share-remote-file', () => ({
  shareLocalFile: vi.fn(),
  getSafeCacheFilename: ({ id, filename }: { id: string; filename: string }) => `${id}-${filename}`,
}));
vi.mock('./uploads', () => ({ pickDocuments: vi.fn(), pickPhotos: vi.fn() }));
const transferStore = vi.hoisted(() => ({
  snapshot: [] as SshTransfer[],
  // Resolved lazily in tests through the mocked subscribers.
  listeners: new Set<() => void>(),
  subscribe: vi.fn((listener: () => void) => {
    transferStore.listeners.add(listener);
    return () => {
      transferStore.listeners.delete(listener);
    };
  }),
  publish(next: SshTransfer[]): void {
    transferStore.snapshot = next;
    for (const listener of transferStore.listeners) {
      listener();
    }
  },
  reset(): void {
    transferStore.snapshot = [];
    transferStore.listeners.clear();
  },
}));
vi.mock('./transfers', () => ({
  subscribeTransfers: transferStore.subscribe,
  transfersSnapshot: () => transferStore.snapshot,
  subscribeSessionTransfers: () => vi.fn<() => void>(),
  sessionTransfersSnapshot: () => [],
  transferLocalUri: (id: string) => `file://${id}`,
  downloadedFileUri: vi.fn(),
  startDownload: vi.fn(),
  startUpload: vi.fn(),
}));

const previewDirectory = 'file:///cache/ssh-file-previews';
const downloadDirectory = 'file:///cache/ssh-files';

function previewFiles(): string[] {
  return [...fakeFs.files.keys()].filter(uri => uri.startsWith(`${previewDirectory}/`));
}

let actions: {
  preview: FilePreview | null;
  openPreview: (entry: typeof image) => Promise<void>;
  sharePreview: () => Promise<void>;
  shareFile: (name: string) => void;
  closePreview: () => void;
  retryPreview: () => void;
  showPreview: (preview: FilePreview) => void;
  pick: (source: 'files' | 'photos') => Promise<void>;
} = {
  preview: null,
  openPreview: () => Promise.resolve(),
  sharePreview: () => Promise.resolve(),
  shareFile: vi.fn<(name: string) => void>(),
  closePreview: vi.fn<() => void>(),
  retryPreview: vi.fn<() => void>(),
  showPreview: vi.fn<(preview: FilePreview) => void>(),
  pick: () => Promise.resolve(),
};
let probeSftpId = 'channel';
let mounted: ReactTestRenderer[] = [];
function Probe() {
  actions = useFileActions({
    sessionId: 'session',
    sftpId: probeSftpId,
    path: '/',
    entries: [],
    onNavigate: vi.fn<() => void>(),
    onChanged: vi.fn<() => void>(),
    confirm: vi.fn<() => void>(),
  });
  return null;
}
const image = {
  name: 'image.png',
  kind: 'file' as const,
  size: 1,
  modifiedUnix: null,
  permissions: null,
};

async function openPreviewCopy(name: string = image.name): Promise<string> {
  await act(async () => {
    await actions.openPreview({ ...image, name });
  });
  const uri = actions.preview?.uri;
  if (uri === null || uri === undefined) {
    throw new Error('expected a downloaded preview');
  }
  return uri;
}

async function mountProbe(): Promise<void> {
  await act(async () => {
    mounted.push(TestRenderer.create(<Probe />));
    await Promise.resolve();
  });
}

function unmountAll(): void {
  act(() => {
    for (const renderer of mounted) {
      renderer.unmount();
    }
  });
  mounted = [];
}

beforeEach(() => {
  fakeFs.reset();
  __resetTempFileRegistryForTests();
  probeSftpId = 'channel';
  transferStore.reset();
  transferStore.subscribe.mockClear();
  vi.mocked(shareLocalFile).mockReset();
  vi.mocked(startDownload).mockReset();
  native.download.mockReset();
  native.download.mockImplementation((_channel, _remote, local) => {
    fakeFs.files.set(local, 'bytes');
    return Promise.resolve();
  });
});

afterEach(() => {
  unmountAll();
  vi.clearAllMocks();
});

it.each(['resolve', 'reject'] as const)(
  'ignores a download that %ss after dismissal',
  async outcome => {
    const download = Promise.withResolvers<undefined>();
    native.download.mockImplementationOnce(async (_channel, _remote, local) => {
      try {
        await download.promise;
      } catch (error) {
        fakeFs.files.set(local, 'partial');
        throw error;
      }
      fakeFs.files.set(local, 'bytes');
    });
    await mountProbe();
    let pending = Promise.resolve();
    await act(async () => {
      pending = actions.openPreview(image);
      await Promise.resolve();
    });
    const local = native.download.mock.calls[0]?.[2];
    act(() => {
      actions.closePreview();
    });
    await act(async () => {
      if (outcome === 'resolve') {
        download.resolve(undefined);
      } else {
        download.reject(new Error('late'));
      }
      await pending;
    });
    expect(actions.preview).toBeNull();
    if (local === undefined) {
      throw new Error('expected the preview download');
    }
    expect(fakeFs.files.has(local)).toBe(false);
  }
);

it('keeps the newer preview when the old download completes last', async () => {
  const download = Promise.withResolvers<undefined>();
  native.download.mockImplementationOnce(async (_channel, _remote, local) => {
    await download.promise;
    fakeFs.files.set(local, 'old bytes');
  });
  await mountProbe();
  let pending = Promise.resolve();
  await act(async () => {
    pending = actions.openPreview(image);
    await Promise.resolve();
  });
  const superseded = native.download.mock.calls[0]?.[2];
  await act(async () => {
    await actions.openPreview({ ...image, name: 'new.png' });
  });
  await act(async () => {
    download.resolve(undefined);
    await pending;
  });
  expect(actions.preview?.name).toBe('new.png');
  expect(previewFiles()).toEqual([actions.preview?.uri]);
  if (superseded === undefined) {
    throw new Error('expected the superseded download');
  }
  expect(fakeFs.files.has(superseded)).toBe(false);
});

async function startPendingPreview() {
  const download = Promise.withResolvers<number>();
  const captured: { signal?: AbortSignal } = {};
  native.download.mockImplementationOnce((...args) => {
    const local = args[2];
    captured.signal = args[3]?.signal;
    fakeFs.files.set(local, 'partial');
    return download.promise;
  });
  await mountProbe();
  let pending = Promise.resolve();
  await act(async () => {
    pending = actions.openPreview(image);
    await Promise.resolve();
  });
  const local = native.download.mock.calls.at(-1)?.[2];
  const signal = captured.signal;
  if (signal === undefined || local === undefined) {
    throw new Error('expected a pending preview download');
  }
  return { download, signal, local, pending: () => pending };
}

it('aborts the in-flight download synchronously when the preview closes', async () => {
  const preview = await startPendingPreview();
  act(() => {
    actions.closePreview();
  });
  expect(preview.signal.aborted).toBe(true);
  await act(async () => {
    preview.download.reject(new Error('cancelled'));
    await preview.pending();
  });
  expect(actions.preview).toBeNull();
  expect(fakeFs.files.has(preview.local)).toBe(false);
  expect(captureEvent).toHaveBeenCalledWith(SSH_SFTP_TRANSFER_EVENT, {
    direction: 'download',
    outcome: 'cancelled',
    category: 'none',
  });
});

it('aborts the superseded download synchronously when another preview opens', async () => {
  const preview = await startPendingPreview();
  let next = Promise.resolve();
  await act(async () => {
    next = actions.openPreview({ ...image, name: 'new.png' });
    await Promise.resolve();
  });
  expect(preview.signal.aborted).toBe(true);
  await act(async () => {
    preview.download.reject(new Error('cancelled'));
    await preview.pending();
    await next;
  });
  expect(actions.preview?.name).toBe('new.png');
  expect(previewFiles()).toEqual([actions.preview?.uri]);
  expect(fakeFs.files.has(preview.local)).toBe(false);
});

it('aborts the in-flight download synchronously when the screen unmounts', async () => {
  const preview = await startPendingPreview();
  unmountAll();
  expect(preview.signal.aborted).toBe(true);
  await act(async () => {
    preview.download.reject(new Error('cancelled'));
    await preview.pending();
  });
});

it('aborts the in-flight download synchronously when the sftp channel changes', async () => {
  const preview = await startPendingPreview();
  probeSftpId = 'channel-2';
  act(() => {
    mounted[0]?.update(<Probe />);
  });
  expect(preview.signal.aborted).toBe(true);
  await act(async () => {
    preview.download.reject(new Error('cancelled'));
    await preview.pending();
  });
});

it('aborts the in-flight download synchronously when a preview request cannot start', async () => {
  const preview = await startPendingPreview();
  await act(async () => {
    await actions.openPreview({ ...image, name: 'archive.bin' });
  });
  expect(preview.signal.aborted).toBe(true);
  await act(async () => {
    preview.download.reject(new Error('cancelled'));
    await preview.pending();
  });
  expect(fakeFs.files.has(preview.local)).toBe(false);
});

it('aborts the in-flight download synchronously when retrying a missing entry', async () => {
  const preview = await startPendingPreview();
  act(() => {
    actions.retryPreview();
  });
  expect(preview.signal.aborted).toBe(true);
  await act(async () => {
    preview.download.reject(new Error('cancelled'));
    await preview.pending();
  });
  expect(actions.preview).toBeNull();
  expect(fakeFs.files.has(preview.local)).toBe(false);
});

it('deletes the preview copy when the preview closes', async () => {
  await mountProbe();
  const uri = await openPreviewCopy();
  expect(fakeFs.files.has(uri)).toBe(true);

  act(() => {
    actions.closePreview();
  });

  expect(fakeFs.files.has(uri)).toBe(false);
});

it('deletes the preview copy when the screen unmounts', async () => {
  await mountProbe();
  const uri = await openPreviewCopy();

  unmountAll();

  expect(fakeFs.files.has(uri)).toBe(false);
});

it('deletes the preview copy when a fixture preview replaces it', async () => {
  await mountProbe();
  const uri = await openPreviewCopy();

  act(() => {
    actions.showPreview({
      name: 'fixture.log',
      kind: 'text',
      loading: false,
      code: null,
      uri: null,
      text: 'fixture',
    });
  });

  expect(fakeFs.files.has(uri)).toBe(false);
});

it('drops the copy a failed download left behind', async () => {
  native.download.mockImplementationOnce((_channel, _remote, local) => {
    fakeFs.files.set(local, 'partial');
    return Promise.reject(new Error('boom'));
  });
  await mountProbe();

  await act(async () => {
    await actions.openPreview(image);
  });

  expect(actions.preview?.code).toBe('Protocol');
  expect(previewFiles()).toEqual([]);
});

it('stops a download that passes the preview limit, whatever size the listing claims', async () => {
  let aborted = false;
  native.download.mockImplementationOnce((...args) => {
    const local = args[2];
    const options = args[3];
    fakeFs.files.set(local, 'partial');
    options?.onProgress?.({ transferred: MAX_IMAGE_PREVIEW_BYTES + 1, total: 1 });
    aborted = options?.signal?.aborted ?? false;
    return Promise.reject(new Error('cancelled'));
  });
  await mountProbe();

  await act(async () => {
    await actions.openPreview(image);
  });

  expect(aborted).toBe(true);
  expect(actions.preview?.uri).toBeNull();
  expect(actions.preview?.code).toBe('TooLarge');
  expect(previewFiles()).toEqual([]);
  expect(captureEvent).toHaveBeenCalledWith(SSH_SFTP_TRANSFER_EVENT, {
    direction: 'download',
    outcome: 'failed',
    category: 'output_limit',
  });
});

it('drops a finished download that is larger than the preview limit', async () => {
  native.download.mockImplementationOnce((_channel, _remote, local) => {
    fakeFs.files.set(local, 'bytes');
    return Promise.resolve(MAX_IMAGE_PREVIEW_BYTES + 1);
  });
  await mountProbe();

  await act(async () => {
    await actions.openPreview(image);
  });

  expect(actions.preview?.uri).toBeNull();
  expect(actions.preview?.code).toBe('TooLarge');
  expect(previewFiles()).toEqual([]);
});

it('clears previews left by an earlier mount and leaves downloads alone', async () => {
  fakeFs.directories.add(previewDirectory);
  const stale = `${previewDirectory}/preview-old-image.png`;
  const download = `${downloadDirectory}/transfer-1-report.pdf`;
  fakeFs.files.set(stale, 'bytes');
  fakeFs.files.set(download, 'bytes');

  await mountProbe();

  expect(fakeFs.files.has(stale)).toBe(false);
  expect(fakeFs.files.get(download)).toBe('bytes');
});

it('keeps a download copy when a preview comes and goes', async () => {
  const download = `${downloadDirectory}/transfer-1-report.pdf`;
  fakeFs.files.set(download, 'bytes');
  await mountProbe();
  await openPreviewCopy();

  act(() => {
    actions.closePreview();
  });
  unmountAll();

  expect(fakeFs.files.get(download)).toBe('bytes');
});

it('keeps a preview another mounted screen still shows', async () => {
  await mountProbe();
  const uri = await openPreviewCopy();

  await mountProbe();

  expect(fakeFs.files.has(uri)).toBe(true);
});

it('ignores active transfer progress and shares only when the download finishes', async () => {
  // Share uses the mocked transfer module, so drive only its snapshot and listeners.
  vi.mocked(startDownload).mockReturnValueOnce('transfer-1');
  vi.mocked(downloadedFileUri).mockReturnValueOnce('file:///cache/transfer-1-report.pdf');
  let renders = 0;
  let shareFile: (name: string) => void = vi.fn<() => void>();
  function ShareProbe() {
    renders += 1;
    shareFile = useFileActions({
      sessionId: 'session',
      sftpId: 'channel',
      path: '/',
      entries: [],
      onNavigate: vi.fn<() => void>(),
      onChanged: vi.fn<() => void>(),
      confirm: vi.fn<() => void>(),
    }).shareFile;
    return null;
  }
  let renderer: ReactTestRenderer | undefined = undefined;
  await act(async () => {
    renderer = TestRenderer.create(<ShareProbe />);
    await Promise.resolve();
  });
  expect(renders).toBe(1);
  expect(transferStore.subscribe).not.toHaveBeenCalled();

  act(() => {
    shareFile('report.pdf');
  });
  expect(transferStore.subscribe).toHaveBeenCalledTimes(1);
  const afterShareRequest = renders;

  act(() => {
    transferStore.publish([
      {
        id: 'transfer-1',
        sessionId: 'session',
        kind: 'download',
        name: 'report.pdf',
        remotePath: '/report.pdf',
        bytes: 50,
        total: 100,
        status: 'active',
        code: null,
      },
    ]);
  });
  expect(renders).toBe(afterShareRequest);
  expect(shareLocalFile).not.toHaveBeenCalled();

  await act(async () => {
    transferStore.publish([
      {
        id: 'transfer-1',
        sessionId: 'session',
        kind: 'download',
        name: 'report.pdf',
        remotePath: '/report.pdf',
        bytes: 100,
        total: 100,
        status: 'done',
        code: null,
      },
    ]);
    await Promise.resolve();
  });
  expect(shareLocalFile).toHaveBeenCalledWith('file:///cache/transfer-1-report.pdf');
  expect(isTempFileRegistered('file:///cache/transfer-1-report.pdf')).toBe(true);
  expect(transferStore.listeners.size).toBe(0);

  const settledRenders = renders;
  act(() => {
    transferStore.publish([
      {
        id: 'transfer-2',
        sessionId: 'session',
        kind: 'download',
        name: 'other.pdf',
        remotePath: '/other.pdf',
        bytes: 1,
        total: 2,
        status: 'active',
        code: null,
      },
    ]);
  });
  expect(renders).toBe(settledRenders);
  act(() => {
    renderer?.unmount();
  });
});

it('reduces picker names before joining them onto the remote directory', async () => {
  await mountProbe();
  vi.mocked(pickDocuments).mockResolvedValue([
    { uri: 'file:///a', name: '../../archive/notes.txt' },
  ]);
  await act(() => actions.pick('files'));
  expect(startUpload).toHaveBeenCalledWith(
    expect.objectContaining({ remotePath: '/notes.txt', name: 'notes.txt' })
  );
});

it('shares a loaded image preview from the cached copy without re-downloading', async () => {
  await mountProbe();
  const uri = await openPreviewCopy();

  await act(async () => {
    await actions.sharePreview();
  });

  expect(startDownload).not.toHaveBeenCalled();
  expect(shareLocalFile).toHaveBeenCalledWith(uri);
  expect(isTempFileRegistered(uri)).toBe(true);

  act(() => {
    actions.closePreview();
  });
  expect(fakeFs.files.has(uri)).toBe(true);
});

it('reports and announces a share failure without rejecting', async () => {
  await mountProbe();
  await openPreviewCopy();
  vi.mocked(shareLocalFile).mockRejectedValueOnce(new Error('share failed'));

  await expect(actions.sharePreview()).resolves.toBeUndefined();

  expect(toast.error).toHaveBeenCalledWith('ssh.files.shareFailed', undefined);
  expect(announceForAccessibility).toHaveBeenCalledWith('ssh.files.shareFailed');
});

it('keeps the cache URI on a loaded text preview and shares that copy', async () => {
  native.download.mockImplementationOnce((_channel, _remote, local) => {
    fakeFs.files.set(local, 'hello world');
    return Promise.resolve(11);
  });
  await mountProbe();
  await act(async () => {
    await actions.openPreview({ ...image, name: 'notes.txt' });
  });
  const uri = actions.preview?.uri;
  if (uri === null || uri === undefined) {
    throw new Error('expected a loaded text preview URI');
  }
  expect(actions.preview?.text).toBe('hello world');

  await act(async () => {
    await actions.sharePreview();
  });

  expect(startDownload).not.toHaveBeenCalled();
  expect(shareLocalFile).toHaveBeenCalledWith(uri);
  expect(isTempFileRegistered(uri)).toBe(true);
});

it('shares nothing for a stale preview tap after the preview closes', async () => {
  await mountProbe();
  await openPreviewCopy();
  const staleShare = actions.sharePreview;

  act(() => {
    actions.closePreview();
  });
  await act(async () => {
    await staleShare();
  });

  expect(shareLocalFile).not.toHaveBeenCalled();
  expect(startDownload).not.toHaveBeenCalled();
});

it('shares nothing for a fixture preview without a cached file', async () => {
  await mountProbe();
  act(() => {
    actions.showPreview({
      name: 'fixture.log',
      kind: 'text',
      loading: false,
      code: null,
      uri: null,
      text: 'fixture',
    });
  });

  await act(async () => {
    await actions.sharePreview();
  });

  expect(shareLocalFile).not.toHaveBeenCalled();
  expect(startDownload).not.toHaveBeenCalled();
});

it('falls back to downloading the original path when the preview is too large', async () => {
  native.download.mockImplementationOnce((...args) => {
    const local = args[2];
    const options = args[3];
    fakeFs.files.set(local, 'partial');
    options?.onProgress?.({ transferred: MAX_IMAGE_PREVIEW_BYTES + 1, total: 1 });
    return Promise.reject(new Error('cancelled'));
  });
  vi.mocked(startDownload).mockReturnValueOnce('transfer-large');
  await mountProbe();
  await act(async () => {
    await actions.openPreview(image);
  });
  expect(actions.preview?.code).toBe('TooLarge');

  await act(async () => {
    await actions.sharePreview();
  });

  expect(startDownload).toHaveBeenCalledWith({
    sessionId: 'session',
    sftpId: 'channel',
    remotePath: '/image.png',
    name: 'image.png',
  });
  expect(shareLocalFile).not.toHaveBeenCalled();
});

it('shares nothing for a non-oversized preview error', async () => {
  native.download.mockImplementationOnce(() => Promise.reject(new Error('boom')));
  await mountProbe();
  await act(async () => {
    await actions.openPreview(image);
  });
  expect(actions.preview?.code).toBe('Protocol');

  await act(async () => {
    await actions.sharePreview();
  });

  expect(startDownload).not.toHaveBeenCalled();
  expect(shareLocalFile).not.toHaveBeenCalled();
});

async function openTooLargePreview(): Promise<void> {
  native.download.mockImplementationOnce((...args) => {
    const local = args[2];
    const options = args[3];
    fakeFs.files.set(local, 'partial');
    options?.onProgress?.({ transferred: MAX_IMAGE_PREVIEW_BYTES + 1, total: 1 });
    return Promise.reject(new Error('cancelled'));
  });
  await mountProbe();
  await act(async () => {
    await actions.openPreview(image);
  });
  expect(actions.preview?.code).toBe('TooLarge');
}

it('shares nothing for a stale too-large fallback tap after the preview closes', async () => {
  await openTooLargePreview();
  const staleShare = actions.sharePreview;

  act(() => {
    actions.closePreview();
  });
  await act(async () => {
    await staleShare();
  });

  expect(startDownload).not.toHaveBeenCalled();
});

it('shares nothing for a stale too-large fallback tap after another preview opens', async () => {
  await openTooLargePreview();
  const staleShare = actions.sharePreview;

  await act(async () => {
    await actions.openPreview({ ...image, name: 'other.png' });
  });
  await act(async () => {
    await staleShare();
  });

  expect(startDownload).not.toHaveBeenCalled();
});
