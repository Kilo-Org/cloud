import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { toast } from 'sonner-native';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { fakeFs } from './fake-file-system.test-helpers';
import { startUpload } from './transfers';
import { pickDocuments } from './uploads';
import { useFileActions } from './use-file-actions';

vi.mock('../native', () => ({
  sshPackage: () => Promise.resolve({}),
  nativeErrorCode: () => 'Protocol',
}));
vi.mock('@/lib/analytics/posthog', () => ({ captureEvent: vi.fn() }));
vi.mock('expo-file-system', async () => {
  const { fakeFs: fake } = await import('./fake-file-system.test-helpers');
  return { Directory: fake.Directory, File: fake.File, Paths: fake.Paths };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({ AccessibilityInfo: { announceForAccessibility: vi.fn() } }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/lib/share-remote-file', () => ({
  shareLocalFile: vi.fn(),
  getSafeCacheFilename: ({ id, filename }: { id: string; filename: string }) => `${id}-${filename}`,
}));
vi.mock('./uploads', () => ({ pickDocuments: vi.fn(), pickPhotos: vi.fn() }));
vi.mock('./transfers', () => ({
  subscribeTransfers: () => vi.fn<() => void>(),
  transfersSnapshot: () => snapshot,
  subscribeSessionTransfers: () => vi.fn<() => void>(),
  sessionTransfersSnapshot: () => snapshot,
  transferLocalUri: (id: string) => `file://${id}`,
  downloadedFileUri: vi.fn(),
  startDownload: vi.fn(),
  startUpload: vi.fn(),
}));
const snapshot: never[] = [];

let actions: {
  pick: (source: 'files' | 'photos') => Promise<void>;
} = { pick: () => Promise.resolve() };
let mounted: ReactTestRenderer[] = [];

function Probe() {
  actions = useFileActions({
    sessionId: 'session',
    sftpId: 'channel',
    path: '/home/user',
    entries: [],
    onNavigate: vi.fn<() => void>(),
    onChanged: vi.fn<() => void>(),
    confirm: vi.fn<() => void>(),
  });
  return null;
}

async function mountProbe(): Promise<void> {
  await act(async () => {
    mounted.push(TestRenderer.create(<Probe />));
    await Promise.resolve();
  });
}

beforeEach(() => {
  fakeFs.reset();
  vi.mocked(startUpload).mockReset();
  vi.mocked(toast.error).mockReset();
  vi.mocked(pickDocuments).mockReset();
});

afterEach(() => {
  act(() => {
    for (const renderer of mounted) {
      renderer.unmount();
    }
  });
  mounted = [];
  vi.clearAllMocks();
});

it('reduces picker names to one file name before uploading', async () => {
  await mountProbe();
  vi.mocked(pickDocuments).mockResolvedValue([
    { uri: 'file:///a', name: '../../archive/notes.txt' },
    { uri: 'file:///b', name: String.raw`..\..\archive\notes.txt` },
    { uri: 'file:///c', name: '/srv/exports/summary.pdf' },
    { uri: 'file:///d', name: 'bad\nname\u0000.txt' },
    { uri: 'file:///e', name: '.env' },
    { uri: 'file:///f', name: 'v1..v2.tar.gz' },
    { uri: 'file:///g', name: 'résumé 2026.pdf' },
  ]);

  await act(() => actions.pick('files'));

  const uploads = vi
    .mocked(startUpload)
    .mock.calls.map(([input]) => [input.name, input.remotePath]);
  expect(uploads).toEqual([
    ['notes.txt', '/home/user/notes.txt'],
    ['notes.txt', '/home/user/notes.txt'],
    ['summary.pdf', '/home/user/summary.pdf'],
    ['badname.txt', '/home/user/badname.txt'],
    ['.env', '/home/user/.env'],
    ['v1..v2.tar.gz', '/home/user/v1..v2.tar.gz'],
    ['résumé 2026.pdf', '/home/user/résumé 2026.pdf'],
  ]);
  expect(vi.mocked(startUpload).mock.calls[0]?.[0]).toMatchObject({
    sessionId: 'session',
    sftpId: 'channel',
    localUri: 'file:///a',
  });
  expect(toast.error).not.toHaveBeenCalled();
});

it('skips unusable picker names and shows one error while valid siblings upload', async () => {
  await mountProbe();
  vi.mocked(pickDocuments).mockResolvedValue([
    { uri: 'file:///a', name: '.' },
    { uri: 'file:///b', name: '..' },
    { uri: 'file:///c', name: '../..' },
    { uri: 'file:///d', name: '/' },
    { uri: 'file:///e', name: '\\' },
    { uri: 'file:///f', name: 'dir/' },
    { uri: 'file:///g', name: '   ' },
    { uri: 'file:///h', name: '\n\u0000' },
    { uri: 'file:///i', name: 'notes.txt' },
  ]);

  await act(() => actions.pick('files'));

  expect(vi.mocked(startUpload).mock.calls).toEqual([
    [
      {
        sessionId: 'session',
        sftpId: 'channel',
        localUri: 'file:///i',
        remotePath: '/home/user/notes.txt',
        name: 'notes.txt',
      },
    ],
  ]);
  expect(toast.error).toHaveBeenCalledTimes(1);
  expect(toast.error).toHaveBeenCalledWith('ssh.files.invalidFileName');
});

it('skips every unusable picker name and shows the error once', async () => {
  await mountProbe();
  vi.mocked(pickDocuments).mockResolvedValue([
    { uri: 'file:///a', name: '..' },
    { uri: 'file:///b', name: 'dir/' },
  ]);

  await act(() => actions.pick('files'));

  expect(startUpload).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledTimes(1);
  expect(toast.error).toHaveBeenCalledWith('ssh.files.invalidFileName');
});
