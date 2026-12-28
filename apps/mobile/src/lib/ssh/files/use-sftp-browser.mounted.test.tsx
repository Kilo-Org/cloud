import { afterEach, expect, it, vi } from 'vitest';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { type SftpEntry } from '../../../../modules/kilo-ssh/src';
import { type SftpBrowser, useSftpBrowser } from './use-sftp-browser';

const ssh = vi.hoisted(() => ({
  openSftp: vi.fn(() => Promise.resolve('channel')),
  resolvePath: vi.fn(() => Promise.resolve('/home/user')),
  listDirectory: vi.fn((): Promise<SftpEntry[]> => Promise.resolve([])),
  closeSftp: vi.fn(() => Promise.resolve()),
}));
vi.mock('../native', () => ({
  sshPackage: () => Promise.resolve(ssh),
  nativeErrorCode: () => 'Protocol',
}));
let mounted: ReactTestRenderer | undefined = undefined;
let browser: SftpBrowser = {
  phase: { kind: 'waiting' },
  path: null,
  entries: [],
  loading: false,
  refreshing: false,
  sftpId: null,
  open: vi.fn<() => void>(),
  refresh: vi.fn<() => void>(),
};
function Probe({ connectionId = 'connection' }: { connectionId?: string | null }) {
  browser = useSftpBrowser(connectionId);
  return null;
}
afterEach(() => {
  act(() => mounted?.unmount());
  vi.clearAllMocks();
});
it('retries the first requested directory even before any listing succeeds', async () => {
  ssh.listDirectory.mockRejectedValueOnce(new Error('offline'));
  await act(async () => {
    mounted = TestRenderer.create(<Probe />);
    await Promise.resolve();
  });
  expect(browser.phase.kind).toBe('error');
  expect(browser.path).toBeNull();
  await act(async () => {
    browser.refresh();
    await Promise.resolve();
  });
  expect(ssh.listDirectory).toHaveBeenNthCalledWith(2, 'channel', '/home/user');
  expect(browser.phase.kind).toBe('ready');
  expect(browser.path).toBe('/home/user');
});
it('closes an opened channel when home resolution fails', async () => {
  ssh.resolvePath.mockRejectedValueOnce(new Error('home unavailable'));
  await act(async () => {
    mounted = TestRenderer.create(<Probe />);
    await Promise.resolve();
  });
  expect(browser.phase.kind).toBe('error');
  expect(ssh.closeSftp).toHaveBeenCalledExactlyOnceWith('channel');
  expect(browser.sftpId).toBeNull();
});
it('resets browser state when the mounted connection disconnects', async () => {
  const entry = {
    name: 'notes.txt',
    kind: 'file' as const,
    size: 12,
    modifiedUnix: null,
    permissions: null,
  };
  ssh.listDirectory.mockResolvedValueOnce([entry]);
  await act(async () => {
    mounted = TestRenderer.create(<Probe connectionId="connection" />);
    await Promise.resolve();
  });
  expect(browser.phase.kind).toBe('ready');
  expect(browser.path).toBe('/home/user');
  expect(browser.entries).toEqual([entry]);
  expect(browser.sftpId).toBe('channel');

  await act(async () => {
    mounted?.update(<Probe connectionId={null} />);
    await Promise.resolve();
  });
  expect(browser.phase).toEqual({ kind: 'waiting' });
  expect(browser.path).toBeNull();
  expect(browser.entries).toEqual([]);
  expect(browser.loading).toBe(false);
  expect(browser.refreshing).toBe(false);
  expect(browser.sftpId).toBeNull();
  expect(ssh.closeSftp).toHaveBeenCalledWith('channel');
});
it('resets browser state when the connection changes', async () => {
  const entry = {
    name: 'notes.txt',
    kind: 'file' as const,
    size: 12,
    modifiedUnix: null,
    permissions: null,
  };
  ssh.openSftp.mockResolvedValueOnce('first-channel').mockResolvedValueOnce('second-channel');
  ssh.listDirectory.mockResolvedValueOnce([entry]).mockResolvedValueOnce([]);
  await act(async () => {
    mounted = TestRenderer.create(<Probe connectionId="first-connection" />);
    await Promise.resolve();
  });
  expect(browser.entries).toEqual([entry]);
  expect(browser.sftpId).toBe('first-channel');

  await act(async () => {
    mounted?.update(<Probe connectionId="second-connection" />);
    await Promise.resolve();
  });
  expect(browser.phase.kind).toBe('ready');
  expect(browser.path).toBe('/home/user');
  expect(browser.entries).toEqual([]);
  expect(browser.sftpId).toBe('second-channel');
  expect(ssh.closeSftp).toHaveBeenCalledWith('first-channel');
});
