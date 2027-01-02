import { beforeEach, describe, expect, it, vi } from 'vitest';

import { mergeSshBackup } from './backup-merge';
import { deleteForward } from './forwards';
import { stopForwardEverywhere } from './forwards-runtime';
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
  mutationFn?: (variables: string) => Promise<unknown>;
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
  listForwardsForHost: vi.fn(() => []),
  SshForwardConflictError: class SshForwardConflictError extends Error {},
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
    incoming: {
      format: 'kilo-ssh',
      version: 1,
      hosts: [
        {
          id: 'incoming-host',
          label: 'incoming',
          hostname: 'incoming.test',
          port: 22,
          username: 'incoming',
          authMethod: 'password',
          password: null,
          keyId: null,
          jumpHostId: null,
          tmuxAttach: false,
          tmuxSessionName: null,
          sortOrder: 0,
          lastConnectedAt: null,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      keys: [],
      knownHosts: [],
      snippets: [],
      forwards: [],
    },
    additions: {
      format: 'kilo-ssh',
      version: 1,
      hosts: [
        {
          id: 'addition-host',
          label: 'addition',
          hostname: 'addition.test',
          port: 2222,
          username: 'addition',
          authMethod: 'password',
          password: null,
          keyId: null,
          jumpHostId: null,
          tmuxAttach: true,
          tmuxSessionName: null,
          sortOrder: 1,
          lastConnectedAt: null,
          createdAt: 3,
          updatedAt: 4,
        },
      ],
      keys: [],
      knownHosts: [],
      snippets: [],
      forwards: [],
    },
    conflicts: [],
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

beforeEach(() => {
  vi.mocked(stopForwardEverywhere).mockReset();
  vi.mocked(deleteForward).mockReset();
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

  it('invalidates forwards and backup on every forward write', () => {
    useSshForwardMutations();
    for (const index of [0, 1]) {
      state.invalidationKeys.length = 0;
      triggerMutation(index);
      expectOnlyDomains('forwards', 'backup');
    }
  });

  it('applies only the confirmed additions during backup import', async () => {
    state.backupData = {};
    const { importBackup, shownPlan } = useSshBackupImport('preview');
    if (shownPlan === null) {
      throw new Error('preview plan was not created');
    }

    await importBackup();

    expect(shownPlan.incoming.hosts.map(host => host.id)).toEqual(['incoming-host']);
    expect(shownPlan.additions.hosts.map(host => host.id)).toEqual(['addition-host']);
    expect(mergeSshBackup).toHaveBeenCalledWith(
      expect.anything(),
      shownPlan.incoming,
      shownPlan.additions
    );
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
