import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { act, TestRenderer } from '@/test/renderer';

import { type SshBackupPlan } from './backup-merge';
import { useSshBackupImport } from './use-backup-import';

const ACCOUNT_A = '00000000-0000-4000-8000-000000000001';
const ACCOUNT_B = '00000000-0000-4000-8000-000000000002';

const state = vi.hoisted(() => ({
  accountId: '00000000-0000-4000-8000-000000000001' as string | null,
  loading: false,
  signingOut: false,
  backupData: {} as unknown,
  plan: {
    incoming: { hosts: [{ label: 'old' }] },
    additions: { hosts: [{ label: 'old' }] },
    conflicts: [] as unknown[],
  },
  getDocumentAsync: vi.fn(),
  readSshBackupFile: vi.fn(),
  openSshBackup: vi.fn(),
  sshBackupFailure: vi.fn(() => 'unavailable'),
  planSshBackupMerge: vi.fn(),
  mergeSshBackup: vi.fn(),
  sshDatabase: vi.fn(),
  invalidate: vi.fn(),
  trackSshImport: vi.fn(),
  toastSuccess: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  canGoBack: false,
  fileDelete: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn(), success: state.toastSuccess },
}));
vi.mock('expo-document-picker', () => ({
  getDocumentAsync: state.getDocumentAsync,
}));
vi.mock('expo-file-system', () => ({
  File: class {
    readonly uri: string;
    readonly exists = true;

    constructor(uri: string) {
      this.uri = uri;
    }

    delete() {
      state.fileDelete(this.uri);
    }
  },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ canGoBack: () => state.canGoBack, back: state.back, replace: vi.fn() }),
}));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: state.replace }),
}));
vi.mock('./analytics', () => ({ trackSshImport: state.trackSshImport }));
vi.mock('./backup-file', () => ({
  openSshBackup: state.openSshBackup,
  readSshBackupFile: state.readSshBackupFile,
  sshBackupFailure: state.sshBackupFailure,
}));
vi.mock('./backup-merge', () => ({
  mergeSshBackup: state.mergeSshBackup,
  planSshBackupMerge: state.planSshBackupMerge,
}));
vi.mock('./backup-payload', () => ({
  BACKUP_COLLECTIONS: ['hosts', 'keys', 'knownHosts', 'snippets', 'forwards'],
}));
vi.mock('./routes', () => ({ SSH_HOSTS_ROUTE: '/ssh' }));
vi.mock('./store', () => ({ sshDatabase: state.sshDatabase }));
vi.mock('./use-backup', () => ({
  useSshBackup: () => ({ data: state.backupData }),
}));
vi.mock('./use-ssh', () => ({
  SSH_KEY: ['ssh'],
  useSshAccountScope: () => ({
    accountId: state.accountId,
    enabled: state.accountId !== null && !state.loading && !state.signingOut,
  }),
  useSshInvalidation: () => state.invalidate,
}));

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
  });
  return { promise, resolve, reject };
}

let latest = undefined as unknown as ReturnType<typeof useSshBackupImport>;
const shownPlans: (SshBackupPlan | null)[] = [];

function Probe() {
  const value = useSshBackupImport();
  latest = value;
  shownPlans.push(value.shownPlan);
  return null;
}

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

function render(): void {
  act(() => {
    mounted = TestRenderer.create(<Probe />);
  });
}

function rerender(): void {
  act(() => {
    mounted?.update(<Probe />);
  });
}

async function loadPreview(): Promise<void> {
  await act(async () => {
    await latest.pickFile();
  });
  act(() => {
    latest.handlePassphraseChange('secret');
  });
  await act(async () => {
    await latest.preview();
  });
}

beforeEach(() => {
  state.accountId = ACCOUNT_A;
  state.loading = false;
  state.signingOut = false;
  state.backupData = {};
  state.plan = {
    incoming: { hosts: [{ label: 'old' }] },
    additions: { hosts: [{ label: 'old' }] },
    conflicts: [],
  };
  state.getDocumentAsync.mockReset().mockResolvedValue({
    canceled: false,
    assets: [{ uri: 'cache://backup', name: 'old backup.age', size: 10 }],
  });
  state.readSshBackupFile.mockReset().mockResolvedValue('armored-old');
  state.openSshBackup.mockReset().mockResolvedValue({});
  state.sshBackupFailure.mockReset().mockReturnValue('unavailable');
  state.planSshBackupMerge.mockReset().mockImplementation(() => state.plan);
  state.mergeSshBackup.mockReset();
  state.sshDatabase.mockReset().mockResolvedValue({ id: 'db' });
  state.invalidate.mockReset().mockResolvedValue(undefined);
  state.trackSshImport.mockReset();
  state.toastSuccess.mockReset();
  state.replace.mockReset();
  state.back.mockReset();
  state.canGoBack = false;
  state.fileDelete.mockReset();
  shownPlans.length = 0;
  setSignOutActive(false);
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
  setSignOutActive(false);
});

describe('SSH backup import scope', () => {
  it('imports a previewed backup into the captured account', async () => {
    render();
    await loadPreview();

    expect(latest.shownFilename).toBe('old backup.age');
    expect(latest.hasPassphrase).toBe(true);
    expect(latest.shownPlan).toBe(state.plan);

    await act(async () => {
      await latest.importBackup();
    });

    expect(state.sshDatabase).toHaveBeenCalledWith(ACCOUNT_A);
    expect(state.mergeSshBackup).toHaveBeenCalledWith(
      { id: 'db' },
      state.plan.incoming,
      state.plan.additions
    );
    expect(state.toastSuccess).toHaveBeenCalled();
    expect(state.replace).toHaveBeenCalledWith('/ssh');
  });

  it('hides and clears the preview when the account changes and refuses stale actions', async () => {
    render();
    await loadPreview();
    expect(latest.shownPlan).toBe(state.plan);

    const staleImport = latest.importBackup;
    const stalePassphrase = latest.handlePassphraseChange;
    shownPlans.length = 0;
    state.accountId = ACCOUNT_B;
    rerender();

    expect(shownPlans[0]).toBeNull();
    expect(latest.shownPlan).toBeNull();
    expect(latest.shownFilename).toBeNull();
    expect(latest.hasPassphrase).toBe(false);

    act(() => {
      stalePassphrase('secret');
    });
    expect(latest.hasPassphrase).toBe(false);

    await act(async () => {
      await staleImport();
    });
    expect(state.mergeSshBackup).not.toHaveBeenCalled();

    state.readSshBackupFile.mockResolvedValue('armored-new');
    await act(async () => {
      await latest.pickFile();
    });
    await act(async () => {
      await latest.preview();
    });
    expect(state.openSshBackup).toHaveBeenLastCalledWith('armored-new', '');
  });

  it('hides and clears the preview when the auth epoch changes for the same account', async () => {
    render();
    await loadPreview();
    const staleImport = latest.importBackup;
    shownPlans.length = 0;

    act(() => {
      bumpAuthEpoch();
    });

    expect(shownPlans[0]).toBeNull();
    expect(latest.shownPlan).toBeNull();
    expect(latest.shownFilename).toBeNull();
    expect(latest.hasPassphrase).toBe(false);

    await act(async () => {
      await staleImport();
    });
    expect(state.mergeSshBackup).not.toHaveBeenCalled();
  });

  it.each([
    ['signing out', { signingOut: true }],
    ['loading', { loading: true }],
  ] as const)('hides the retained preview while %s is active', async (_label, transition) => {
    render();
    await loadPreview();
    expect(latest.shownPlan).toBe(state.plan);
    shownPlans.length = 0;

    Object.assign(state, transition);
    rerender();

    expect(shownPlans[0]).toBeNull();
    expect(latest.shownPlan).toBeNull();
    expect(latest.shownFilename).toBeNull();
    expect(latest.shownFailure).toBeNull();
    expect(latest.hasPassphrase).toBe(false);
    expect(latest.busy).toBe(false);
  });

  it('refuses to start operations while sign-out is active', async () => {
    render();
    setSignOutActive(true);
    state.getDocumentAsync.mockClear();

    await act(async () => {
      await latest.pickFile();
    });
    expect(state.getDocumentAsync).not.toHaveBeenCalled();

    act(() => {
      latest.handlePassphraseChange('secret');
    });
    expect(latest.hasPassphrase).toBe(false);
  });

  it('deletes the cached picker file when the account changes during the read', async () => {
    const read = deferred<string>();
    let readStarted: () => void = () => undefined;
    const readStartedPromise = new Promise<void>(resolve => {
      readStarted = resolve;
    });
    state.readSshBackupFile.mockImplementation(() => {
      readStarted();
      return read.promise;
    });
    render();

    let picking: Promise<void> = Promise.resolve();
    await act(async () => {
      picking = latest.pickFile();
      await readStartedPromise;
    });
    expect(state.readSshBackupFile).toHaveBeenCalled();

    state.accountId = ACCOUNT_B;
    rerender();
    await act(async () => {
      read.resolve('armored-old');
      await picking;
    });

    expect(state.fileDelete).toHaveBeenCalledWith('cache://backup');
    expect(latest.shownFilename).toBeNull();
    expect(state.trackSshImport).not.toHaveBeenCalled();
  });

  it('deletes the cached picker file when the account changes during picking', async () => {
    const picking = deferred<{
      canceled: boolean;
      assets: { uri: string; name: string; size: number }[];
    }>();
    state.getDocumentAsync.mockReturnValue(picking.promise);
    render();

    let pending: Promise<void> = Promise.resolve();
    await act(async () => {
      pending = latest.pickFile();
      await Promise.resolve();
    });

    state.accountId = ACCOUNT_B;
    rerender();
    await act(async () => {
      picking.resolve({
        canceled: false,
        assets: [{ uri: 'cache://stale', name: 'old backup.age', size: 10 }],
      });
      await pending;
    });

    expect(state.fileDelete).toHaveBeenCalledWith('cache://stale');
    expect(state.readSshBackupFile).not.toHaveBeenCalled();
    expect(state.trackSshImport).not.toHaveBeenCalled();
  });

  it('does not publish a decrypted preview started under a previous account', async () => {
    const decrypted = deferred<unknown>();
    state.openSshBackup.mockReturnValue(decrypted.promise);
    render();
    await act(async () => {
      await latest.pickFile();
    });
    act(() => {
      latest.handlePassphraseChange('secret');
    });

    let previewing: Promise<void> = Promise.resolve();
    await act(async () => {
      previewing = latest.preview();
      await Promise.resolve();
    });
    expect(state.openSshBackup).toHaveBeenCalled();

    state.accountId = ACCOUNT_B;
    rerender();
    await act(async () => {
      decrypted.resolve({});
      await previewing;
    });

    expect(latest.shownPlan).toBeNull();
    expect(state.trackSshImport).not.toHaveBeenCalled();
  });

  it('does not merge a preview into an account that changed while the database opened', async () => {
    const opening = deferred<unknown>();
    state.sshDatabase.mockReturnValue(opening.promise);
    render();
    await loadPreview();

    let importing: Promise<void> = Promise.resolve();
    await act(async () => {
      importing = latest.importBackup();
      await Promise.resolve();
    });
    expect(state.sshDatabase).toHaveBeenCalledWith(ACCOUNT_A);

    state.accountId = ACCOUNT_B;
    rerender();
    await act(async () => {
      opening.resolve({ id: 'db-b' });
      await importing;
    });

    expect(state.mergeSshBackup).not.toHaveBeenCalled();
    expect(state.toastSuccess).not.toHaveBeenCalled();
    expect(state.replace).not.toHaveBeenCalled();
  });

  it('does not confirm or navigate after the scope changes while invalidating', async () => {
    const invalidating = deferred<undefined>();
    let invalidateStarted: () => void = () => undefined;
    const invalidateStartedPromise = new Promise<void>(resolve => {
      invalidateStarted = resolve;
    });
    state.invalidate.mockImplementation(() => {
      invalidateStarted();
      return invalidating.promise;
    });
    render();
    await loadPreview();

    let importing: Promise<void> = Promise.resolve();
    await act(async () => {
      importing = latest.importBackup();
      await invalidateStartedPromise;
    });
    expect(state.mergeSshBackup).toHaveBeenCalledTimes(1);

    state.accountId = ACCOUNT_B;
    rerender();
    await act(async () => {
      invalidating.resolve(undefined);
      await importing;
    });

    expect(state.toastSuccess).not.toHaveBeenCalled();
    expect(state.replace).not.toHaveBeenCalled();
  });
});
