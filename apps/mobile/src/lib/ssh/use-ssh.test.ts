import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  deleteForward,
  getForward,
  listForwardsForHost,
  type SshForward,
  SshForwardConflictError,
  updateForward,
} from './forwards';
import { stopForwardEverywhere } from './forwards-runtime';
import { deleteHost } from './hosts';
import { useSshBackupImport } from './use-backup-import';
import { useSshForwardMutations } from './use-forwards';
import {
  useSshConfigImport,
  useSshHostMutations,
  useSshInvalidation,
  useSshKeyMutations,
  useSshKnownHostMutations,
  useSshSnippetMutations,
} from './use-ssh';

type MutationOptions = {
  mutationFn?: (variables: unknown) => Promise<unknown>;
  onSuccess?: (data: unknown, variables: unknown, context: unknown) => unknown;
};

const state = vi.hoisted(() => ({
  mutations: [] as MutationOptions[],
  invalidationKeys: [] as unknown[][],
  pendingInvalidations: [] as (() => void)[],
  holdInvalidations: false,
  backupData: undefined as unknown,
}));

vi.mock('react', () => ({
  useCallback: <T>(fn: T): T => fn,
  useEffect: () => undefined,
  useRef: (value: unknown) => ({ current: value }),
  useState: (value: unknown) => [
    typeof value === 'function' ? (value as () => unknown)() : value,
    () => undefined,
  ],
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));

vi.mock('@tanstack/react-query', () => ({
  useMutation: (options: MutationOptions) => {
    state.mutations.push(options);
    return options;
  },
  useQuery: () => ({ data: undefined }),
  useQueryClient: () => ({
    invalidateQueries: (filters: { queryKey: unknown[] }) => {
      state.invalidationKeys.push(filters.queryKey);
      if (!state.holdInvalidations) {
        return Promise.resolve();
      }
      return new Promise<void>(resolve => {
        state.pendingInvalidations.push(resolve);
      });
    },
  }),
}));

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ utsUserId: 'account-1', isLoading: false, isSigningOut: false }),
}));

vi.mock('sonner-native', () => ({
  toast: { error: () => undefined, success: () => undefined },
}));

vi.mock('./database', () => ({
  normalizeAccountId: (value: string | null | undefined) => value ?? null,
}));

vi.mock('./store', () => ({ sshDatabase: () => Promise.resolve({}) }));

vi.mock('./config-import', () => ({ importSshConfig: vi.fn() }));

vi.mock('./hosts', () => ({
  createHost: vi.fn(),
  deleteHost: vi.fn(),
  getHost: vi.fn(),
  listHosts: vi.fn(() => []),
  updateHost: vi.fn(),
}));

vi.mock('./keys', () => ({
  createKey: vi.fn(),
  listKeyMetadata: vi.fn(() => []),
}));

vi.mock('./known-hosts', () => ({
  listKnownHosts: vi.fn(() => []),
  removeKnownHost: vi.fn(),
}));

vi.mock('./snippets', () => ({
  createSnippet: vi.fn(),
  deleteSnippet: vi.fn(),
  listSnippets: vi.fn(() => []),
  reorderSnippets: vi.fn(),
  updateSnippet: vi.fn(),
}));

vi.mock('./forwards', () => ({
  createForward: vi.fn(),
  deleteForward: vi.fn(),
  getForward: vi.fn(),
  listForwardsForHost: vi.fn(() => []),
  SshForwardConflictError: class MockSshForwardConflictError extends Error {},
  updateForward: vi.fn(),
}));

vi.mock('./forwards-runtime', () => ({
  forwardsSnapshot: () => new Map(),
  stopForwardEverywhere: vi.fn(),
  subscribeForwards: () => () => undefined,
}));

vi.mock('expo-document-picker', () => ({ getDocumentAsync: vi.fn() }));
vi.mock('expo-file-system', () => ({
  File: function File(uri: string) {
    return { uri };
  },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ canGoBack: () => false, back: vi.fn() }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: vi.fn() }),
}));
vi.mock('./analytics', () => ({ trackSshImport: vi.fn() }));
vi.mock('./backup-file', () => ({
  openSshBackup: vi.fn(),
  readSshBackupFile: vi.fn(),
  sshBackupFailure: vi.fn(),
}));
vi.mock('./backup-merge', () => ({
  mergeSshBackup: vi.fn(),
  planSshBackupMerge: () => ({
    incoming: { hosts: [], keys: [], knownHosts: [], snippets: [], forwards: [] },
    additions: { hosts: [], keys: [], knownHosts: [], snippets: [], forwards: [] },
  }),
}));
vi.mock('./backup-payload', () => ({
  BACKUP_COLLECTIONS: ['hosts', 'keys', 'knownHosts', 'snippets', 'forwards'],
}));
vi.mock('./routes', () => ({ SSH_HOSTS_ROUTE: '/ssh' }));
vi.mock('./use-backup', () => ({
  useSshBackup: () => ({ data: state.backupData }),
}));

function expectOnlyDomains(...domains: string[]): void {
  expect(state.invalidationKeys.map(key => key.join('/')).sort()).toEqual(
    domains.map(domain => `ssh/${domain}`).sort()
  );
}

function triggerMutation(index: number): void {
  const options = state.mutations[index];
  if (options === undefined) {
    throw new Error(`mutation ${index} was not registered`);
  }
  options.onSuccess?.(undefined, undefined, undefined);
}

function forwardWithId(id: string): SshForward {
  return {
    id,
    hostId: 'host-1',
    direction: 'local',
    bindHost: '127.0.0.1',
    bindPort: 8080,
    destinationHost: 'localhost',
    destinationPort: 80,
    autoStart: false,
    label: null,
  };
}

beforeEach(() => {
  vi.mocked(stopForwardEverywhere).mockReset();
  vi.mocked(deleteForward).mockReset();
  vi.mocked(getForward).mockReset();
  vi.mocked(listForwardsForHost).mockReset();
  vi.mocked(updateForward).mockReset();
  vi.mocked(deleteHost).mockReset();
  state.mutations.length = 0;
  state.invalidationKeys.length = 0;
  state.pendingInvalidations.length = 0;
  state.holdInvalidations = false;
  state.backupData = undefined;
});

describe('SSH query invalidation scope', () => {
  it('invalidates only the named domains and never the ssh root', async () => {
    const invalidate = useSshInvalidation('hosts', 'backup', 'hosts');
    await invalidate();
    expectOnlyDomains('hosts', 'backup');
  });

  it('invalidates hosts, editor, and backup on host save and cascaded domains on delete', () => {
    useSshHostMutations();

    triggerMutation(0);
    expectOnlyDomains('hosts', 'editor', 'backup');

    state.invalidationKeys.length = 0;
    triggerMutation(1);
    expectOnlyDomains('hosts', 'editor', 'snippets', 'forwards', 'backup');
  });

  it('invalidates known hosts and backup when a known host is removed', () => {
    useSshKnownHostMutations();
    triggerMutation(0);
    expectOnlyDomains('known-hosts', 'backup');
  });

  it('invalidates editor and backup when a key is created', () => {
    useSshKeyMutations();
    triggerMutation(0);
    expectOnlyDomains('editor', 'backup');
  });

  it('invalidates snippets and backup on every snippet write', () => {
    useSshSnippetMutations();
    for (const index of [0, 1, 2]) {
      state.invalidationKeys.length = 0;
      triggerMutation(index);
      expectOnlyDomains('snippets', 'backup');
    }
  });

  it('invalidates hosts, editor, forwards, and backup on config import', () => {
    useSshConfigImport();
    triggerMutation(0);
    expectOnlyDomains('hosts', 'editor', 'forwards', 'backup');
  });

  it('deletes a forward and resolves while its native stop is still pending', async () => {
    vi.mocked(stopForwardEverywhere).mockReturnValue(new Promise<void>(() => undefined));
    useSshForwardMutations();
    const remove = state.mutations[1];
    if (remove?.mutationFn === undefined) {
      throw new Error('remove mutation was not registered');
    }

    await remove.mutationFn('forward-1');

    expect(stopForwardEverywhere).toHaveBeenCalledWith('forward-1');
    expect(deleteForward).toHaveBeenCalledWith(expect.anything(), 'forward-1');
  });

  it('stops the previous listener when a saved forward changes its binding and resolves while the stop is pending', async () => {
    const previous: SshForward = {
      id: 'forward-1',
      hostId: 'host-1',
      direction: 'local',
      bindHost: '127.0.0.1',
      bindPort: 8080,
      destinationHost: 'localhost',
      destinationPort: 80,
      autoStart: false,
      label: null,
    };
    const updated: SshForward = { ...previous, bindPort: 8081 };
    vi.mocked(getForward).mockReturnValue(previous);
    vi.mocked(updateForward).mockReturnValue(updated);
    vi.mocked(stopForwardEverywhere).mockReturnValue(new Promise<void>(() => undefined));
    useSshForwardMutations();
    const save = state.mutations[0];
    if (save?.mutationFn === undefined) {
      throw new Error('save mutation was not registered');
    }

    await save.mutationFn({
      id: 'forward-1',
      forward: {
        hostId: updated.hostId,
        direction: updated.direction,
        bindHost: updated.bindHost,
        bindPort: updated.bindPort,
        destinationHost: updated.destinationHost,
        destinationPort: updated.destinationPort,
        autoStart: updated.autoStart,
        label: updated.label,
      },
    });

    expect(getForward).toHaveBeenCalledWith(expect.anything(), 'forward-1');
    expect(stopForwardEverywhere).toHaveBeenCalledWith('forward-1');
  });

  it('keeps a listener running when a saved forward only changes its label or auto-start', async () => {
    const previous: SshForward = {
      id: 'forward-1',
      hostId: 'host-1',
      direction: 'local',
      bindHost: '127.0.0.1',
      bindPort: 8080,
      destinationHost: 'localhost',
      destinationPort: 80,
      autoStart: false,
      label: null,
    };
    const updated: SshForward = { ...previous, autoStart: true, label: 'renamed' };
    vi.mocked(getForward).mockReturnValue(previous);
    vi.mocked(updateForward).mockReturnValue(updated);
    useSshForwardMutations();
    const save = state.mutations[0];
    if (save?.mutationFn === undefined) {
      throw new Error('save mutation was not registered');
    }

    await save.mutationFn({
      id: 'forward-1',
      forward: {
        hostId: updated.hostId,
        direction: updated.direction,
        bindHost: updated.bindHost,
        bindPort: updated.bindPort,
        destinationHost: updated.destinationHost,
        destinationPort: updated.destinationPort,
        autoStart: updated.autoStart,
        label: updated.label,
      },
    });

    expect(stopForwardEverywhere).not.toHaveBeenCalled();
  });

  it('leaves the listener running when saving a forward is refused', async () => {
    vi.mocked(getForward).mockReturnValue({
      id: 'forward-1',
      hostId: 'host-1',
      direction: 'local',
      bindHost: '127.0.0.1',
      bindPort: 8080,
      destinationHost: 'localhost',
      destinationPort: 80,
      autoStart: false,
      label: null,
    });
    vi.mocked(updateForward).mockImplementation(() => {
      throw new SshForwardConflictError('already forwarded');
    });
    useSshForwardMutations();
    const save = state.mutations[0];
    if (save?.mutationFn === undefined) {
      throw new Error('save mutation was not registered');
    }

    await expect(
      save.mutationFn({
        id: 'forward-1',
        forward: {
          hostId: 'host-1',
          direction: 'local',
          bindHost: '127.0.0.1',
          bindPort: 8080,
          destinationHost: 'localhost',
          destinationPort: 80,
          autoStart: false,
          label: null,
        },
      })
    ).rejects.toBeInstanceOf(SshForwardConflictError);
    expect(stopForwardEverywhere).not.toHaveBeenCalled();
  });

  it('stops cascaded forward listeners after deleting a host without waiting for teardown', async () => {
    vi.mocked(listForwardsForHost).mockReturnValue([
      forwardWithId('forward-1'),
      forwardWithId('forward-2'),
    ]);
    vi.mocked(stopForwardEverywhere).mockReturnValue(new Promise<void>(() => undefined));
    useSshHostMutations();
    const remove = state.mutations[1];
    if (remove?.mutationFn === undefined) {
      throw new Error('remove mutation was not registered');
    }

    await remove.mutationFn('host-1');

    expect(listForwardsForHost).toHaveBeenCalledWith(expect.anything(), 'host-1');
    expect(deleteHost).toHaveBeenCalledWith(expect.anything(), 'host-1');
    expect(
      vi.mocked(listForwardsForHost).mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    ).toBeLessThan(vi.mocked(deleteHost).mock.invocationCallOrder[0] ?? Number.NEGATIVE_INFINITY);
    expect(stopForwardEverywhere).toHaveBeenCalledWith('forward-1');
    expect(stopForwardEverywhere).toHaveBeenCalledWith('forward-2');
  });

  it('leaves forwards running when deleting a host fails', async () => {
    vi.mocked(listForwardsForHost).mockReturnValue([forwardWithId('forward-1')]);
    vi.mocked(deleteHost).mockImplementation(() => {
      throw new Error('delete failed');
    });
    useSshHostMutations();
    const remove = state.mutations[1];
    if (remove?.mutationFn === undefined) {
      throw new Error('remove mutation was not registered');
    }

    await expect(remove.mutationFn('host-1')).rejects.toThrow('delete failed');
    expect(stopForwardEverywhere).not.toHaveBeenCalled();
  });

  it('invalidates forwards and backup on every forward write', () => {
    useSshForwardMutations();
    for (const index of [0, 1]) {
      state.invalidationKeys.length = 0;
      triggerMutation(index);
      expectOnlyDomains('forwards', 'backup');
    }
  });

  it('awaits every affected domain invalidation during backup import', async () => {
    state.backupData = {};
    state.holdInvalidations = true;
    const { importBackup } = useSshBackupImport('preview');

    let settled = false;
    const importing = (async () => {
      await importBackup();
      settled = true;
    })();
    await Promise.resolve();
    await Promise.resolve();

    expect(state.pendingInvalidations).toHaveLength(6);
    expect(settled).toBe(false);
    expectOnlyDomains('hosts', 'editor', 'known-hosts', 'snippets', 'forwards', 'backup');

    for (const resolve of state.pendingInvalidations.splice(0)) {
      resolve();
    }
    await importing;
    expect(settled).toBe(true);
  });
});
