/* eslint-disable max-lines -- one suite owns every member the account boundary clears */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const nativeSearchMock = vi.hoisted(() => ({
  clearSystemSearchIndex: vi.fn<() => Promise<void>>(),
}));

const telemetryMock = vi.hoisted(() => ({
  captureTelemetry: vi.fn(),
}));

const recentPrsMock = vi.hoisted(() => ({
  clearRecentPrs: vi.fn<() => Promise<void>>(),
}));

const notificationsMock = vi.hoisted(() => ({
  dismissAllNotificationsAsync: vi.fn<() => Promise<void>>(),
  dismissNotificationAsync: vi.fn<(identifier: string) => Promise<void>>(),
  getPresentedNotificationsAsync: vi.fn<() => Promise<unknown[]>>(),
}));

const sessionCatalogMock = vi.hoisted(() => ({
  clearNativeSessionCatalog: vi.fn<() => Promise<boolean>>(),
}));

const formDraftMock = vi.hoisted(() => ({
  clearFormDrafts: vi.fn(),
}));

const shareMock = vi.hoisted(() => ({
  clearAccountStagedSharePayloads: vi.fn(),
  clearAccountStagedShareNavigation: vi.fn(),
}));

const mergeOperationKeyMock = vi.hoisted(() => ({
  clearMergeOperationKeys: vi.fn(),
}));

const sshNativeMock = vi.hoisted(() => ({
  answerHostKey: vi.fn<(requestId: string, accept: boolean) => boolean>(),
  answerPrompts: vi.fn<(requestId: string, answers: string[] | null) => boolean>(),
  closeShell: vi.fn<(shellId: string) => void>(),
  closeSftp: vi.fn<(sftpId: string) => Promise<void>>(),
  disconnect: vi.fn<(sessionId: string) => Promise<void>>(),
  listSessions: vi.fn<() => Promise<unknown[]>>(),
  listForwards: vi.fn<() => Promise<unknown[]>>(),
  stopForwardById: vi.fn<(forwardId: string) => Promise<void>>(),
  upload: vi.fn<() => Promise<number>>(),
  download: vi.fn<() => Promise<number>>(),
}));

type EncryptedTestClient = {
  getAllSync: <T>(source: string, ...params: (string | number | null)[]) => T[];
  runSync: (source: string, ...params: (string | number | null)[]) => void;
  withTransactionSync: (task: () => void) => void;
};

const encryptedKvMock = vi.hoisted(() => ({
  client: null as EncryptedTestClient | null,
  gate: undefined as Promise<void> | undefined,
  failOpen: false,
}));

const sshIds = vi.hoisted(() => {
  let next = 0;
  return {
    nextId: () => {
      next += 1;
      return `00000000-0000-4000-8000-${String(next).padStart(12, '0')}`;
    },
  };
});

const secureStoreMock = vi.hoisted(() => {
  const items = new Map<string, string>();
  return {
    items,
    getItemAsync: vi.fn<(key: string) => Promise<string | null>>(key =>
      Promise.resolve(items.get(key) ?? null)
    ),
    setItemAsync: vi.fn<(key: string, value: string) => Promise<void>>((key, value) => {
      items.set(key, value);
      return Promise.resolve();
    }),
    deleteItemAsync: vi.fn<(key: string) => Promise<void>>(key => {
      items.delete(key);
      return Promise.resolve();
    }),
  };
});

vi.mock('expo-secure-store', () => ({
  getItemAsync: secureStoreMock.getItemAsync,
  setItemAsync: secureStoreMock.setItemAsync,
  deleteItemAsync: secureStoreMock.deleteItemAsync,
}));

vi.mock('expo-crypto', () => ({ randomUUID: sshIds.nextId }));

vi.mock('@/lib/persist/encrypted-kv', () => ({
  encryptedDatabase: async () => {
    await Promise.resolve();
    if (encryptedKvMock.gate !== undefined) {
      await encryptedKvMock.gate;
    }
    if (encryptedKvMock.failOpen) {
      throw new Error('SQLCipher open failed');
    }
    if (encryptedKvMock.client === null) {
      throw new Error('SSH test database was not initialized');
    }
    return encryptedKvMock.client;
  },
}));

vi.mock('@/lib/analytics/posthog', () => ({ captureEvent: vi.fn() }));

vi.mock('expo-notifications', () => ({
  dismissAllNotificationsAsync: notificationsMock.dismissAllNotificationsAsync,
  dismissNotificationAsync: notificationsMock.dismissNotificationAsync,
  getPresentedNotificationsAsync: notificationsMock.getPresentedNotificationsAsync,
}));

vi.mock('@/lib/ssh/native', () => ({
  sshPackage: () => Promise.resolve(sshNativeMock),
  nativeErrorCode: () => null,
}));

vi.mock('@/lib/native-system-search', () => nativeSearchMock);

// The staged share deliveries are the account-bound store this clear owns; its
// own suites pin which entries survive the boundary and which do not.
vi.mock('@/lib/share-payload', () => ({
  clearAccountStagedSharePayloads: shareMock.clearAccountStagedSharePayloads,
}));
vi.mock('@/lib/share-navigation', () => ({
  clearAccountStagedShareNavigation: shareMock.clearAccountStagedShareNavigation,
}));

// The App Intents catalog is the same titles in another place; the boundary's
// real clear helper runs against this faked bridge.
vi.mock('@/lib/app-actions/native-bridge', () => sessionCatalogMock);

vi.mock('@/lib/telemetry/error-sink', () => telemetryMock);

// The stored PR recents are the other account-bound store this clear owns; the
// recents module reaches SecureStore on import, so it is mocked here.
vi.mock('@/lib/pr-review/recent-prs', () => recentPrsMock);

// The draft map has no reader outside a mounted form, so the boundary's call is
// spied here; the store's own behavior is pinned in `lib/form-draft.mounted.test.tsx`.
vi.mock('@/lib/form-draft', () => formDraftMock);

// The retained merge intent keys live in a module-level store; the boundary's
// call is spied here and the store's own behavior is pinned in
// `lib/operation-key-store.test.ts`.
vi.mock('@/lib/pr-review/merge/pr-merge-operation-key', () => mergeOperationKeyMock);

/* eslint-disable import/first */
// vi.mock is hoisted by Vitest before the real import resolves.
import {
  isSessionGoalCollapsed,
  setSessionGoalCollapsed,
} from '@/components/agents/session-goal-collapse';
import {
  getSessionPreviewSnapshot,
  openSessionPreviewStore,
} from '@/components/agents/session-preview-state';
import { getViewedFiles, toggleViewedFile } from '@/lib/pr-review/viewed-files';
import {
  getCodeReviewerAnalyticsSelection,
  setCodeReviewerAnalyticsPeriod,
  setCodeReviewerAnalyticsPlatform,
} from '@/lib/hooks/use-code-reviewer-analytics-filters';
import {
  conversationRetentionKey,
  retainConversationAcrossMounts,
} from '@/lib/pr-review/discussion/conversation-retention';
import { createLauncherSurfacesPublisher } from '@/lib/launcher-surfaces-publish';
import { type ConversationComment } from '@/lib/pr-review/discussion/review-discussion-types';
import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setProtectedDataAvailable } from '@/lib/protected-data';
import { readSshBackup } from '@/lib/ssh/backup-payload';
import { setCreatedKeyId, takeCreatedKeyId } from '@/lib/ssh/created-key';
import { type SqlValue } from '@/lib/ssh/database';
import { createSshTestDatabase } from '@/lib/ssh/database.test-helpers';
import { livePreviewUris } from '@/lib/ssh/files/cache-cleanup';
import {
  clearAllTransfers,
  jobs,
  publishTransfers,
  transfers,
  transfersSnapshot,
} from '@/lib/ssh/files/transfers-state';
import { createForward } from '@/lib/ssh/forwards';
import {
  adoptForwards,
  clearAllSessionForwards,
  forwardsSnapshot,
} from '@/lib/ssh/forwards-runtime';
import { createHost } from '@/lib/ssh/hosts';
import { createKey } from '@/lib/ssh/keys';
import { trustHostKey } from '@/lib/ssh/known-hosts';
import { createSnippet } from '@/lib/ssh/snippets';
import { clearSshSessions } from '@/lib/ssh/session/teardown';
import { sshDatabase } from '@/lib/ssh/store';
import { _resetSshStoreClearStateForTests } from '@/lib/ssh/store-clear';
import {
  isKeyAccessUnlocked,
  resetKeyAccess,
  setKeyAccessUnlocked,
} from '@/lib/ssh/session/biometric-state';
import { clearIdleNotify, setIdleNotify } from '@/lib/ssh/session/idle-notify';
import { live, type LiveSession, openingNativeSessionIds } from '@/lib/ssh/session/live';
import { clearSshSessionOwner, recordSshSessionOwner } from '@/lib/ssh/session/owner';
import {
  clearSessions,
  sessionById,
  sessionList,
  writeSession,
} from '@/lib/ssh/session/session-store';
import { trackInFlightConnect, waitForSshClear } from '@/lib/ssh/session/native-teardown';
import { SSH_SESSION_OWNER_KEY, SSH_STORE_CLEAR_PENDING_KEY } from '@/lib/storage-keys';
import {
  clearSystemSearchIndexOnSignedOutLaunch,
  clearSessionScopedState,
} from './session-scoped-state';
import {
  markNeedsInputPosted,
  markNeedsInputReplyResult,
  readNeedsInputPresentation,
  retireNeedsInputReplyResult,
} from '@/lib/needs-input-presentation';
import {
  _resetNeedsInputReplyDraftForTests,
  peekNeedsInputReplyDraft,
  rememberNeedsInputReplyDraft,
} from '@/lib/needs-input-reply-draft';
import {
  clearHighlightCacheForTests,
  highlightCacheStatsForTests,
  highlightLine,
} from '@/lib/pr-review/diff/highlight';
import { prLinkDraft } from '@/lib/pr-review/pr-link-draft';
import {
  clearAllMergePartialSuccess,
  consumeMergePartialSuccess,
  setMergePartialSuccess,
} from '@/lib/pr-review/merge/merge-result-banner-store';
import { prDiffSelectionSlot } from '@/lib/route-registry';
import {
  getSelectedBranchOverride,
  resetSelectedBranchOverrides,
  setSelectedBranchOverride,
} from '@/components/agents/new-session-repository-state';
/* eslint-enable import/first */

/** Shared deleted-URI log and root-existence state for the mocked expo-file-system. */
const fakeFs = vi.hoisted(() => {
  const deleted: string[] = [];
  const state = { rootExists: true, cacheDirs: new Set<string>() };

  // eslint-disable-next-line unicorn/consistent-function-scoping -- vi.hoisted runs before module scope
  function segmentOf(part: unknown): string {
    return typeof part === 'string' ? part : (part as { uri: string }).uri;
  }

  class DirectoryMock {
    readonly uri: string;
    get exists(): boolean {
      return this.uri.startsWith('file:///cache/')
        ? state.cacheDirs.has(this.uri)
        : state.rootExists;
    }
    constructor(...parts: unknown[]) {
      this.uri = parts.map(part => segmentOf(part)).join('/');
    }
    delete(): void {
      deleted.push(this.uri);
      if (this.uri.startsWith('file:///cache/')) {
        state.cacheDirs.delete(this.uri);
      } else {
        state.rootExists = false;
      }
    }
  }

  const paths: { appleSharedContainers: Record<string, string>; cache: string; document: string } =
    {
      appleSharedContainers: {},
      cache: 'file:///cache',
      document: 'file:///documents',
    };

  return {
    Directory: DirectoryMock,
    File: vi.fn(),
    Paths: paths,
    deleted,
    state,
  };
});

const mocks = vi.hoisted(() => ({
  clearClipboardImages: vi.fn(),
  clearChatBackends: vi.fn(),
  waitForChatBackendsClear: vi.fn<() => Promise<void>>(),
  clearFilePartCache: vi.fn(),
  clearMarkdownImageConfirmMemory: vi.fn(),
  clearSessionAutoApprove: vi.fn(),
  clearUserSessionTitles: vi.fn(),
  clearToolCardImageCache: vi.fn(),
  clearRemoteMcpServers: vi.fn(),
  waitForRemoteMcpServersClear: vi.fn<() => Promise<void>>(),
  clearSettingsToolsEnabled: vi.fn(),
  waitForSettingsToolsClear: vi.fn<() => Promise<void>>(),
  clearTrustedHosts: vi.fn(),
  waitForTrustedHostsClear: vi.fn<() => Promise<void>>(),
  forgetRemoteMcp: vi.fn(),
  clearTrustedImageHosts: vi.fn(),
  waitForTrustedImageHostsClear: vi.fn<() => Promise<void>>(),
  clearRepoSelectionSenders: vi.fn(),
  clearLauncherSurfaces: vi.fn(),
  clearLastOpenedSession: vi.fn(),
  waitForLastOpenedSessionClear: vi.fn<() => Promise<void>>(),
  clearLastRoute: vi.fn(),
  waitForLastRouteClear: vi.fn<() => Promise<void>>(),
  notifyArtifactsChanged: vi.fn(),
  reapTempFiles: vi.fn(),
  resetArtifactMirrorSyncState: vi.fn(),
}));

vi.mock('expo-file-system', () => ({
  Directory: fakeFs.Directory,
  File: fakeFs.File,
  Paths: fakeFs.Paths,
}));
// `artifact-mirror-paths` is the only Platform.OS branch; Android reads the
// mirror from `Paths.document`.
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));

vi.mock('@/components/agents/file-part-cache', () => ({
  clearFilePartCache: mocks.clearFilePartCache,
}));
vi.mock('@/components/agents/markdown-image-confirm', () => ({
  clearMarkdownImageConfirmMemory: mocks.clearMarkdownImageConfirmMemory,
}));
vi.mock('@/components/agents/session-auto-approve', () => ({
  clearSessionAutoApprove: mocks.clearSessionAutoApprove,
}));
// The per-session rename titles are account-scoped memory; the boundary's call is
// observed through this spy, and the store's own suite pins what it clears.
vi.mock('@/components/agents/session-detail-rename-state', () => ({
  clearUserSessionTitles: mocks.clearUserSessionTitles,
}));
// Partial on purpose: the mirror's manifest reads `extensionForMime` from this
// module, and `clearArtifactMirror` never calls it.
vi.mock('@/components/agents/tool-card-image-cache', () => ({
  clearToolCardImageCache: mocks.clearToolCardImageCache,
}));
vi.mock('@/lib/agent-attachments/clipboard-image', () => ({
  clearClipboardImages: mocks.clearClipboardImages,
}));
vi.mock('@/lib/hooks/use-trusted-hosts', () => ({
  clearTrustedHosts: mocks.clearTrustedHosts,
  waitForTrustedHostsClear: mocks.waitForTrustedHostsClear,
}));
// Image-host trust is a second SecureStore preference; its module reaches
// SecureStore and Sentry on import, so it is mocked beside the link list.
vi.mock('@/lib/hooks/use-trusted-image-hosts', () => ({
  clearTrustedImageHosts: mocks.clearTrustedImageHosts,
  waitForTrustedImageHostsClear: mocks.waitForTrustedImageHostsClear,
}));
vi.mock('@/lib/temp-file-registry', () => ({ reapTempFiles: mocks.reapTempFiles }));
// The remote MCP connection, its stored servers and the settings-tools group
// switch are account-scoped; their own suites cover what each clear resets.
vi.mock('@/lib/chat/remote-mcp', () => ({ forgetRemoteMcp: mocks.forgetRemoteMcp }));
vi.mock('@/lib/chat/remote-mcp-store', () => ({
  clearRemoteMcpServers: mocks.clearRemoteMcpServers,
  waitForRemoteMcpServersClear: mocks.waitForRemoteMcpServersClear,
}));
// The backend store reaches native crypto and SecureStore. Its own tests cover
// credential removal across account changes.
vi.mock('@/lib/chat/backend-store', () => ({
  clearChatBackends: mocks.clearChatBackends,
  waitForChatBackendsClear: mocks.waitForChatBackendsClear,
}));
vi.mock('@/lib/chat/settings-tools-switch', () => ({
  clearSettingsToolsEnabled: mocks.clearSettingsToolsEnabled,
  waitForSettingsToolsClear: mocks.waitForSettingsToolsClear,
}));
// The debounced repository-selection send state is a separate module, so the
// boundary suite observes the clear through this spy.
vi.mock('@/lib/hooks/repo-selection-senders', () => ({
  clearRepoSelectionSenders: mocks.clearRepoSelectionSenders,
}));
// The OS launcher surfaces and the two durable records are device-wide and their
// modules reach the native launcher bridge and SecureStore on import, so the
// boundary suite observes their clears through these spies. Their own suites
// pin what each clear removes.
vi.mock('@/lib/native-launcher-surfaces', () => ({
  clearLauncherSurfaces: mocks.clearLauncherSurfaces,
}));
vi.mock('@/lib/last-opened-session', () => ({
  clearLastOpenedSession: mocks.clearLastOpenedSession,
  waitForLastOpenedSessionClear: mocks.waitForLastOpenedSessionClear,
}));
vi.mock('@/lib/last-route', () => ({
  clearLastRoute: mocks.clearLastRoute,
  waitForLastRouteClear: mocks.waitForLastRouteClear,
}));
vi.mock('@/lib/artifacts/artifact-provider-native', () => ({
  notifyArtifactsChanged: mocks.notifyArtifactsChanged,
}));
// The engine's memo reset is observed through this spy; its own suite covers
// what the reset does to a later run.
vi.mock('@/lib/artifacts/artifact-mirror-sync', () => ({
  resetArtifactMirrorSyncState: mocks.resetArtifactMirrorSyncState,
}));

/** Every mocked member, in declaration order; the mirror and goal stores stay real. */
const SESSION_MEMBERS = [
  mocks.clearTrustedHosts,
  mocks.clearTrustedImageHosts,
  mocks.clearMarkdownImageConfirmMemory,
  mocks.clearToolCardImageCache,
  mocks.clearFilePartCache,
  mocks.clearClipboardImages,
  mocks.clearSessionAutoApprove,
  mocks.clearUserSessionTitles,
  mocks.forgetRemoteMcp,
  mocks.clearRemoteMcpServers,
  mocks.clearChatBackends,
  mocks.clearSettingsToolsEnabled,
  mocks.clearRepoSelectionSenders,
  shareMock.clearAccountStagedSharePayloads,
  shareMock.clearAccountStagedShareNavigation,
  mocks.clearLauncherSurfaces,
  mocks.clearLastOpenedSession,
  mocks.clearLastRoute,
];

/** Android mirror root: `Paths.document` plus the mirror folder name. */
const MIRROR_ROOT_URI = 'file:///documents/artifacts';

async function flushMicrotasks(turns: number): Promise<void> {
  if (turns <= 0) {
    return;
  }
  await Promise.resolve();
  await flushMicrotasks(turns - 1);
}

const EMPTY_SSH_BACKUP = {
  format: 'kilo-ssh',
  version: 1,
  hosts: [],
  keys: [],
  knownHosts: [],
  snippets: [],
  forwards: [],
};

async function seedPriorAccountSshRows(): Promise<void> {
  const db = await sshDatabase();
  const key = createKey(
    db,
    {
      label: 'prior-key',
      algorithm: 'ed25519',
      source: 'imported',
      privateKeyOpenssh: 'prior-private-key',
      publicKeyOpenssh: 'ssh-ed25519 prior',
      fingerprintSha256: 'SHA256:prior-key',
      passphrase: 'prior-key-passphrase',
    },
    100
  );
  const host = createHost(
    db,
    {
      label: 'prior-host',
      hostname: 'prior.example',
      username: 'prior',
      authMethod: 'password',
      password: 'prior-host-password',
      keyId: key.id,
    },
    101
  );
  trustHostKey(
    db,
    {
      hostPattern: 'prior.example',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'prior-host-key',
      fingerprintSha256: 'SHA256:prior-host',
    },
    102
  );
  createSnippet(db, { label: 'prior-snippet', command: 'cat ~/.ssh/id_ed25519' }, 103);
  createForward(db, {
    hostId: host.id,
    direction: 'local',
    bindHost: '127.0.0.1',
    bindPort: 18080,
    destinationHost: 'prior.example',
    destinationPort: 80,
    autoStart: false,
    label: 'prior-forward',
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  _resetSshStoreClearStateForTests();
  secureStoreMock.getItemAsync.mockImplementation(key =>
    Promise.resolve(secureStoreMock.items.get(key) ?? null)
  );
  secureStoreMock.setItemAsync.mockImplementation((key, value) => {
    secureStoreMock.items.set(key, value);
    return Promise.resolve();
  });
  secureStoreMock.deleteItemAsync.mockImplementation(key => {
    secureStoreMock.items.delete(key);
    return Promise.resolve();
  });
  const sshTestDb = createSshTestDatabase();
  encryptedKvMock.client = {
    getAllSync: <T>(source: string, ...params: SqlValue[]): T[] =>
      sshTestDb.getAllSync<T>(source, params),
    runSync: (source: string, ...params: SqlValue[]) => {
      sshTestDb.runSync(source, params);
    },
    withTransactionSync: (task: () => void) => {
      sshTestDb.withTransactionSync(task);
    },
  };
  encryptedKvMock.gate = undefined;
  encryptedKvMock.failOpen = false;
  setProtectedDataAvailable(true);
  clearHighlightCacheForTests();
  _resetNeedsInputReplyDraftForTests();
  resetSelectedBranchOverrides();
  clearAllMergePartialSuccess();
  prDiffSelectionSlot.clearAll();
  notificationsMock.dismissAllNotificationsAsync.mockResolvedValue(undefined);
  notificationsMock.dismissNotificationAsync.mockResolvedValue(undefined);
  notificationsMock.getPresentedNotificationsAsync.mockResolvedValue([]);
  mocks.waitForChatBackendsClear.mockResolvedValue(undefined);
  mocks.waitForRemoteMcpServersClear.mockResolvedValue(undefined);
  mocks.waitForSettingsToolsClear.mockResolvedValue(undefined);
  mocks.waitForTrustedHostsClear.mockResolvedValue(undefined);
  mocks.waitForTrustedImageHostsClear.mockResolvedValue(undefined);
  mocks.waitForLastOpenedSessionClear.mockResolvedValue(undefined);
  mocks.waitForLastRouteClear.mockResolvedValue(undefined);
  fakeFs.deleted.length = 0;
  fakeFs.state.rootExists = true;
  fakeFs.state.cacheDirs.clear();
  livePreviewUris.clear();
  secureStoreMock.items.clear();
  nativeSearchMock.clearSystemSearchIndex.mockResolvedValue(undefined);
  recentPrsMock.clearRecentPrs.mockResolvedValue(undefined);
  sessionCatalogMock.clearNativeSessionCatalog.mockResolvedValue(true);
  sshNativeMock.answerHostKey.mockReturnValue(true);
  sshNativeMock.answerPrompts.mockReturnValue(true);
  sshNativeMock.closeShell.mockImplementation(() => undefined);
  sshNativeMock.closeSftp.mockResolvedValue(undefined);
  sshNativeMock.disconnect.mockResolvedValue(undefined);
  sshNativeMock.listSessions.mockResolvedValue([]);
  sshNativeMock.listForwards.mockResolvedValue([]);
  sshNativeMock.stopForwardById.mockResolvedValue(undefined);
  sshNativeMock.upload.mockResolvedValue(0);
  sshNativeMock.download.mockResolvedValue(0);
  live.clear();
  openingNativeSessionIds.clear();
  clearSessions();
  await clearAllSessionForwards();
  clearIdleNotify();
  clearAllTransfers();
  resetKeyAccess();
  takeCreatedKeyId();
  await clearSshSessionOwner();
  await waitForSshClear();
  vi.clearAllMocks();
});

describe('clearSessionScopedState', () => {
  it('clears the OS search index exactly once per call', () => {
    void clearSessionScopedState();
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);

    void clearSessionScopedState();
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(2);
  });

  it('dismisses delivered OS notifications and clears presentation markers', async () => {
    markNeedsInputPosted('ses_a');
    markNeedsInputReplyResult('ses_a', 'fcm-remote-a');

    void clearSessionScopedState();

    expect(notificationsMock.dismissAllNotificationsAsync).toHaveBeenCalledTimes(1);
    expect(await readNeedsInputPresentation('ses_a')).toBe('absent');
    const report = vi.fn<(error: unknown) => void>();
    await retireNeedsInputReplyResult('ses_a', report);
    expect(notificationsMock.dismissNotificationAsync).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it('reports a rejected delivered-notification dismissal and keeps clearing', async () => {
    const failure = new Error('notification shade unavailable');
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);

    expect(() => {
      void clearSessionScopedState();
    }).not.toThrow();

    await vi.waitFor(() => {
      expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
        error: failure,
        level: 'warning',
        tags: { 'error.subsystem': 'notifications', 'error.operation': 'dismiss-all' },
      });
    });
    expect(recentPrsMock.clearRecentPrs).toHaveBeenCalledTimes(1);
  });

  it('clears highlighted diff text, drafts, branch overrides, route slots, and merge banners', () => {
    highlightLine('const privateToken = "acct-a";', 'typescript');
    expect(highlightCacheStatsForTests().entries).toBe(1);
    rememberNeedsInputReplyDraft('ses_a', 'private answer');
    prLinkDraft.text = 'https://github.com/acme/private/pull/1';
    const repository = { platform: 'github', fullName: 'acme/private', isPrivate: true } as const;
    setSelectedBranchOverride(repository, 'feature/acct-a');
    expect(getSelectedBranchOverride(repository)).toBe('feature/acct-a');
    prDiffSelectionSlot.set('acme/private#1', {
      owner: 'acme',
      repo: 'private',
      number: 1,
      path: 'src/index.ts',
      side: 'RIGHT',
      line: 12,
      selectedText: 'const privateToken = "acct-a";',
    });
    setMergePartialSuccess(
      { owner: 'acme', repo: 'private', number: 1 },
      { reason: 'branch delete failed' }
    );

    void clearSessionScopedState();

    expect(highlightCacheStatsForTests()).toEqual({ entries: 0, characters: 0 });
    expect(peekNeedsInputReplyDraft('ses_a')).toBeNull();
    expect(prLinkDraft.text).toBe('');
    expect(getSelectedBranchOverride(repository)).toBeNull();
    expect(prDiffSelectionSlot.get('acme/private#1')).toBeUndefined();
    expect(consumeMergePartialSuccess({ owner: 'acme', repo: 'private', number: 1 })).toBeNull();
  });

  it('awaits every durable SecureStore clear scheduled at the boundary', async () => {
    const gate = Promise.withResolvers<undefined>();
    mocks.waitForTrustedHostsClear.mockImplementationOnce(() => gate.promise);
    let settled = false;

    const observe = (async () => {
      await clearSessionScopedState();
      settled = true;
    })();
    await waitForSshClear();
    await flushMicrotasks(10);

    expect(settled).toBe(false);
    gate.resolve(undefined);
    await observe;
    expect(settled).toBe(true);
    for (const wait of [
      mocks.waitForTrustedHostsClear,
      mocks.waitForTrustedImageHostsClear,
      mocks.waitForRemoteMcpServersClear,
      mocks.waitForChatBackendsClear,
      mocks.waitForSettingsToolsClear,
      mocks.waitForLastOpenedSessionClear,
      mocks.waitForLastRouteClear,
    ]) {
      expect(wait).toHaveBeenCalledTimes(1);
    }
  });

  it('drops the stored PR recents the index folds into every document set', () => {
    void clearSessionScopedState();
    expect(recentPrsMock.clearRecentPrs).toHaveBeenCalledTimes(1);
  });

  it('drops the open preview, the typed PR link and the merge results', () => {
    const ref = { owner: 'octocat', repo: 'hello', number: 1 };
    openSessionPreviewStore({
      sessionId: 'ses_1',
      title: 'Private title',
      initialRenameValue: '',
      live: false,
      statusKind: null,
      needsInput: false,
      totalCostMicrodollars: null,
      onOpen: () => undefined,
    });
    prLinkDraft.text = 'https://github.com/octocat/hello/pull/1';
    setMergePartialSuccess(ref, { reason: 'branch protected' });

    void clearSessionScopedState();

    expect(getSessionPreviewSnapshot().target).toBeNull();
    expect(prLinkDraft.text).toBe('');
    expect(consumeMergePartialSuccess(ref)).toBeNull();
  });

  it('drops the viewed files of the previous account from memory and disk', async () => {
    const ref = { owner: 'octocat', repo: 'hello', number: 1 };
    await toggleViewedFile({ ...ref, headSha: 'sha', path: 'secret.ts' });
    await expect(getViewedFiles(ref, 'sha')).resolves.toEqual(['secret.ts']);

    await clearSessionScopedState();

    await expect(getViewedFiles(ref, 'sha')).resolves.toEqual([]);
    expect([...secureStoreMock.items.values()].join('')).not.toContain('secret.ts');
  });

  it('settles only after the device-wide clears settle', async () => {
    const index = Promise.withResolvers<undefined>();
    nativeSearchMock.clearSystemSearchIndex.mockReturnValueOnce(index.promise);
    let settled = false;
    const clearing = (async () => {
      await clearSessionScopedState();
      settled = true;
    })();
    await flushMicrotasks(200);
    expect(settled).toBe(false);

    index.resolve(undefined);
    await clearing;
    expect(settled).toBe(true);
  });

  it('drops the staged share deliveries at the account boundary', () => {
    // Both boundaries (sign-out and a direct account switch) run this clear,
    // so staged share state belongs to one account session.
    void clearSessionScopedState();
    expect(shareMock.clearAccountStagedSharePayloads).toHaveBeenCalledTimes(1);
    expect(shareMock.clearAccountStagedShareNavigation).toHaveBeenCalledTimes(1);

    void clearSessionScopedState();
    expect(shareMock.clearAccountStagedSharePayloads).toHaveBeenCalledTimes(2);
    expect(shareMock.clearAccountStagedShareNavigation).toHaveBeenCalledTimes(2);
  });

  it('keeps clearing after a staged-share clear throws', () => {
    shareMock.clearAccountStagedSharePayloads.mockImplementationOnce(() => {
      throw new Error('share store unavailable');
    });

    expect(() => {
      void clearSessionScopedState();
    }).not.toThrow();

    expect(shareMock.clearAccountStagedShareNavigation).toHaveBeenCalledTimes(1);
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);
  });

  it('drops the App Intents catalog that names the previous account’s sessions', () => {
    void clearSessionScopedState();
    expect(sessionCatalogMock.clearNativeSessionCatalog).toHaveBeenCalledTimes(1);

    void clearSessionScopedState();
    expect(sessionCatalogMock.clearNativeSessionCatalog).toHaveBeenCalledTimes(2);
  });

  it('reports a rejected catalog clear and keeps clearing the rest', async () => {
    const failure = new Error('The catalog store refused the clear.');
    sessionCatalogMock.clearNativeSessionCatalog.mockRejectedValue(failure);

    expect(() => {
      void clearSessionScopedState();
    }).not.toThrow();

    await vi.waitFor(() => {
      expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
        error: failure,
        level: 'warning',
        tags: { 'error.subsystem': 'app-intent-catalog', 'error.operation': 'clear' },
      });
    });
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);
  });

  it('drops the OS launcher surfaces and the durable last-session records', () => {
    // The shortcuts/tile labels and the two records belong to the account that
    // wrote them, and both boundaries drop them with the other account-scoped
    // members.
    void clearSessionScopedState();

    expect(mocks.clearLauncherSurfaces).toHaveBeenCalledTimes(1);
    expect(mocks.clearLastOpenedSession).toHaveBeenCalledTimes(1);
    expect(mocks.clearLastRoute).toHaveBeenCalledTimes(1);

    void clearSessionScopedState();

    expect(mocks.clearLauncherSurfaces).toHaveBeenCalledTimes(2);
    expect(mocks.clearLastOpenedSession).toHaveBeenCalledTimes(2);
    expect(mocks.clearLastRoute).toHaveBeenCalledTimes(2);
  });

  it('makes the live launcher publisher write its derivation again', () => {
    // The parent layout stays mounted across an account switch, and the
    // derived list can match the one just written, so the boundary reaches the
    // mounted publisher as well as the OS surface.
    const publish = vi.fn<(payload: unknown) => void>();
    const publisher = createLauncherSurfacesPublisher(publish, () => {
      mocks.clearLauncherSurfaces();
    });
    const launcherTargets = {
      newAgentUrl: 'kiloapp:///cloud/sessions/new',
      needsInputUrl: null,
      openLastSessionUrl: null,
    };
    const translate = (key: string): string => key;

    publisher.apply(launcherTargets, translate);
    expect(publish).toHaveBeenCalledTimes(1);

    void clearSessionScopedState();

    publisher.apply(launcherTargets, translate);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('drops the retained PR discussion conversation', () => {
    // Real store, real clear: a conversation retained under one account is
    // gone after the boundary, so an evicted first page reads empty.
    const retentionKey = conversationRetentionKey({
      userId: 'user_a',
      organizationId: null,
      ref: { platform: 'github', owner: 'octocat', repo: 'hello', number: 1 },
    });
    const comment = { id: 'c1' } as unknown as ConversationComment;
    expect(
      retainConversationAcrossMounts(
        retentionKey,
        [{ conversation: [comment], truncated: true }],
        true
      )
    ).toEqual({ comments: [comment], truncated: true });

    void clearSessionScopedState();

    expect(retainConversationAcrossMounts(retentionKey, [{ conversation: [] }], false)).toEqual({
      comments: [],
      truncated: false,
    });
  });

  it('reports a rejected recents clear instead of leaving it unhandled', async () => {
    const failure = new Error('The stored pull requests did not clear.');
    recentPrsMock.clearRecentPrs.mockRejectedValue(failure);

    expect(() => {
      void clearSessionScopedState();
    }).not.toThrow();

    await vi.waitFor(() => {
      expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
        error: failure,
        level: 'warning',
        tags: { 'error.subsystem': 'recent-prs', 'error.operation': 'clear' },
      });
    });
  });

  it('stays synchronous and reports a rejected native clear instead of swallowing it', async () => {
    const failure = new Error('The system search index failed with code 2.');
    nativeSearchMock.clearSystemSearchIndex.mockRejectedValue(failure);

    expect(() => {
      void clearSessionScopedState();
    }).not.toThrow();
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);

    // The fire-and-forget clear owns its own rejection handler: the failure is
    // reported, never left unhandled (an unhandled rejection fails this file).
    await vi.waitFor(() => {
      expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
        error: failure,
        level: 'warning',
        tags: { 'error.subsystem': 'system-search', 'error.operation': 'clear' },
        fingerprint: ['system-search', 'clear'],
      });
    });
  });
});

describe('clearSystemSearchIndexOnSignedOutLaunch', () => {
  it('re-runs the idempotent OS search clear for the signed-out launch', () => {
    clearSystemSearchIndexOnSignedOutLaunch();
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);
  });

  it('re-runs notification dismissal and durable SecureStore clears on signed-out launch', () => {
    clearSystemSearchIndexOnSignedOutLaunch();

    expect(notificationsMock.dismissAllNotificationsAsync).toHaveBeenCalledTimes(1);
    for (const clear of [
      mocks.clearTrustedHosts,
      mocks.clearTrustedImageHosts,
      mocks.clearRemoteMcpServers,
      mocks.clearChatBackends,
      mocks.clearSettingsToolsEnabled,
      mocks.clearLastOpenedSession,
      mocks.clearLastRoute,
    ]) {
      expect(clear).toHaveBeenCalledTimes(1);
    }
  });

  it('re-runs the App Intents catalog clear for the signed-out launch', () => {
    // The teardown fired its clear without awaiting it; a process killed before
    // it landed would otherwise leave the previous account's sessions named by
    // Siri for the whole signed-out window.
    clearSystemSearchIndexOnSignedOutLaunch();
    expect(sessionCatalogMock.clearNativeSessionCatalog).toHaveBeenCalledTimes(1);
  });

  it('re-runs the OS launcher-surface clear for the signed-out launch', () => {
    // The shortcuts, the quick-settings tile and the Quick Actions are
    // device-wide and label themselves from the signed-in account's sessions, so
    // a sign-out whose clear never landed must not keep offering the previous
    // account's session for the whole signed-out window.
    clearSystemSearchIndexOnSignedOutLaunch();

    expect(mocks.clearLauncherSurfaces).toHaveBeenCalledTimes(1);

    clearSystemSearchIndexOnSignedOutLaunch();

    expect(mocks.clearLauncherSurfaces).toHaveBeenCalledTimes(2);
  });

  it('makes a mounted launcher publisher write its derivation again after the launch', () => {
    // The clear runs outside the publisher, so the surface revision it records is
    // what stops a publisher from treating its own last payload as current.
    const publish = vi.fn<(payload: unknown) => void>();
    const publisher = createLauncherSurfacesPublisher(publish, () => {
      mocks.clearLauncherSurfaces();
    });
    const launcherTargets = {
      newAgentUrl: 'kiloapp:///cloud/sessions/new',
      needsInputUrl: null,
      openLastSessionUrl: null,
    };
    const translate = (key: string): string => key;

    publisher.apply(launcherTargets, translate);
    expect(publish).toHaveBeenCalledTimes(1);

    clearSystemSearchIndexOnSignedOutLaunch();

    publisher.apply(launcherTargets, translate);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('re-runs the stored PR recents delete for the signed-out launch', () => {
    // The recents key is device-global and the index collector folds it into the
    // search documents, so a sign-out whose delete never landed would let the
    // next account's first sync publish the previous account's pull requests.
    clearSystemSearchIndexOnSignedOutLaunch();

    expect(recentPrsMock.clearRecentPrs).toHaveBeenCalledTimes(1);

    clearSystemSearchIndexOnSignedOutLaunch();

    expect(recentPrsMock.clearRecentPrs).toHaveBeenCalledTimes(2);
  });

  it('deletes the mirror root once, then signals the provider', () => {
    let mirrorWasGone: boolean | null = null;
    mocks.notifyArtifactsChanged.mockImplementationOnce(() => {
      mirrorWasGone = !fakeFs.state.rootExists;
    });

    clearSystemSearchIndexOnSignedOutLaunch();

    expect(fakeFs.deleted).toEqual([MIRROR_ROOT_URI]);
    expect(fakeFs.state.rootExists).toBe(false);
    expect(mirrorWasGone).toBe(true);
    expect(mocks.notifyArtifactsChanged).toHaveBeenCalledTimes(1);
  });

  it('stays idempotent and never throws when the mirror is already gone', () => {
    clearSystemSearchIndexOnSignedOutLaunch();
    fakeFs.deleted.length = 0;

    expect(() => {
      clearSystemSearchIndexOnSignedOutLaunch();
    }).not.toThrow();

    expect(fakeFs.deleted).toEqual([]);
    expect(mocks.notifyArtifactsChanged).toHaveBeenCalledTimes(2);
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(2);
  });

  it('reports a failed re-clear through telemetry and never throws', async () => {
    const failure = new Error('The system search index failed with code 2.');
    nativeSearchMock.clearSystemSearchIndex.mockRejectedValue(failure);

    expect(() => {
      clearSystemSearchIndexOnSignedOutLaunch();
    }).not.toThrow();

    await vi.waitFor(() => {
      expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
        error: failure,
        level: 'warning',
        tags: { 'error.subsystem': 'system-search', 'error.operation': 'clear' },
        fingerprint: ['system-search', 'clear'],
      });
    });
  });

  it('does not report a re-clear the index did not answer in time', async () => {
    // The next signed-out launch repeats the clear, so a timeout is not a defect.
    // Reading the code is the reporter's decision point, so it signals the end of
    // the fire-and-forget handler.
    const { promise: classified, resolve } = Promise.withResolvers<undefined>();
    const timeout = new Error('The system search index did not respond.');
    Object.defineProperty(timeout, 'code', {
      get: () => {
        resolve(undefined);
        return 'ERR_SYSTEM_SEARCH_TIMEOUT';
      },
    });
    nativeSearchMock.clearSystemSearchIndex.mockRejectedValue(timeout);

    clearSystemSearchIndexOnSignedOutLaunch();
    await classified;

    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);
    expect(telemetryMock.captureTelemetry).not.toHaveBeenCalled();
  });

  it('disconnects surviving native SSH sessions and forwards on a signed-out launch', async () => {
    await recordSshSessionOwner('user-a');
    expect(secureStoreMock.items.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
    sshNativeMock.listSessions.mockResolvedValueOnce([
      {
        sessionId: 'surviving-native',
        appSessionId: 'surviving-app',
        viaSessionId: null,
        host: 'web.test',
        port: 22,
        username: 'alice',
        shellIds: ['surviving-shell'],
        sftpIds: ['surviving-sftp'],
        forwardIds: ['surviving-fwd'],
      },
    ]);
    sshNativeMock.listForwards.mockResolvedValueOnce([
      {
        forwardId: 'surviving-fwd',
        sessionId: 'surviving-native',
        direction: 'local',
        bindHost: '127.0.0.1',
        bindPort: 8080,
        port: 8080,
      },
    ]);

    clearSystemSearchIndexOnSignedOutLaunch();
    await waitForSshClear();

    expect(sshNativeMock.closeShell).toHaveBeenCalledWith('surviving-shell');
    expect(sshNativeMock.closeSftp).toHaveBeenCalledWith('surviving-sftp');
    expect(sshNativeMock.stopForwardById).toHaveBeenCalledWith('surviving-fwd');
    expect(sshNativeMock.disconnect).toHaveBeenCalledWith('surviving-native');
    expect(secureStoreMock.items.has(SSH_SESSION_OWNER_KEY)).toBe(false);
    expect(secureStoreMock.deleteItemAsync).toHaveBeenCalledWith(SSH_SESSION_OWNER_KEY);
  });
});

// The mirror and goal-disclosure stores stay real, so the wiring is under test.
describe('clearSessionScopedState', () => {
  it('deletes the browsable mirror root', () => {
    void clearSessionScopedState();

    expect(fakeFs.deleted).toEqual([MIRROR_ROOT_URI]);
    expect(fakeFs.state.rootExists).toBe(false);
  });

  it('signals the platform provider once the mirror is gone', () => {
    let mirrorWasGone: boolean | null = null;
    mocks.notifyArtifactsChanged.mockImplementationOnce(() => {
      mirrorWasGone = !fakeFs.state.rootExists;
    });

    void clearSessionScopedState();

    expect(mocks.notifyArtifactsChanged).toHaveBeenCalledTimes(1);
    expect(mirrorWasGone).toBe(true);
  });

  it('resets the sync engine, clears every member, and reaps all temp copies', () => {
    void clearSessionScopedState();

    expect(mocks.resetArtifactMirrorSyncState).toHaveBeenCalledTimes(1);
    expect(mocks.reapTempFiles).toHaveBeenCalledWith({ all: true });
    for (const member of SESSION_MEMBERS) {
      expect(member).toHaveBeenCalledTimes(1);
    }
  });

  it('still deletes the mirror and reaps when an earlier member throws', () => {
    mocks.clearTrustedHosts.mockImplementationOnce(() => {
      throw new Error('secure store unavailable');
    });

    expect(() => {
      void clearSessionScopedState();
    }).not.toThrow();

    expect(fakeFs.deleted).toEqual([MIRROR_ROOT_URI]);
    expect(mocks.reapTempFiles).toHaveBeenCalledWith({ all: true });
    expect(recentPrsMock.clearRecentPrs).toHaveBeenCalledTimes(1);
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);
  });

  it('still reaps when the sync-engine memo reset throws', () => {
    mocks.resetArtifactMirrorSyncState.mockImplementationOnce(() => {
      throw new Error('engine memo held');
    });

    expect(() => {
      void clearSessionScopedState();
    }).not.toThrow();

    expect(fakeFs.deleted).toEqual([MIRROR_ROOT_URI]);
    expect(mocks.reapTempFiles).toHaveBeenCalledWith({ all: true });
    expect(recentPrsMock.clearRecentPrs).toHaveBeenCalledTimes(1);
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);
  });

  it('still clears PR recents and OS search when temp-file cleanup throws', () => {
    mocks.reapTempFiles.mockImplementationOnce(() => {
      throw new Error('temp files unavailable');
    });

    expect(() => {
      void clearSessionScopedState();
    }).not.toThrow();

    expect(recentPrsMock.clearRecentPrs).toHaveBeenCalledTimes(1);
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);
  });

  // The goal-disclosure store stays real, like the mirror: this asserts the
  // wiring through the actual in-memory map rather than a spy on its clear.
  it('drops the per-session goal disclosure flag on sign-out', () => {
    setSessionGoalCollapsed('session-scoped-goal', true);
    expect(isSessionGoalCollapsed('session-scoped-goal')).toBe(true);

    void clearSessionScopedState();

    expect(isSessionGoalCollapsed('session-scoped-goal')).toBe(false);
  });

  // The analytics filters store stays real as well: the next account must not
  // open an organization on the previous account's platform and period.
  it('drops the per-organization analytics selection on sign-out', () => {
    setCodeReviewerAnalyticsPlatform('session-scoped-analytics-org', 'gitlab');
    setCodeReviewerAnalyticsPeriod('session-scoped-analytics-org', 90);
    expect(getCodeReviewerAnalyticsSelection('session-scoped-analytics-org')).toEqual({
      platform: 'gitlab',
      period: 90,
    });

    void clearSessionScopedState();

    expect(getCodeReviewerAnalyticsSelection('session-scoped-analytics-org')).toEqual({
      platform: 'github',
      period: 30,
    });
  });

  it('drops the typed profile form drafts, including their secrets', () => {
    void clearSessionScopedState();

    expect(formDraftMock.clearFormDrafts).toHaveBeenCalled();
  });

  it('drops the retained merge intent keys, so no merge replays across accounts', () => {
    void clearSessionScopedState();

    expect(mergeOperationKeyMock.clearMergeOperationKeys).toHaveBeenCalled();
  });

  it('disconnects active native SSH sessions and clears all JS SSH session state', async () => {
    vi.useFakeTimers();
    try {
      const abortController = new AbortController();
      const transferAbort = new AbortController();
      const reconnectCallback = vi.fn();
      const timer = setTimeout(() => {
        reconnectCallback();
      }, 60_000);
      const entry: LiveSession = {
        id: 'ssh-app-1',
        authEpoch: currentAuthEpoch(),
        host: {
          id: 'host-1',
          label: 'prod',
          hostname: 'prod.test',
          port: 22,
          username: 'alice',
          authMethod: 'password',
          password: null,
          keyId: null,
          jumpHostId: null,
          tmuxAttach: false,
          tmuxSessionName: null,
          sortOrder: 0,
          createdAt: 0,
          updatedAt: 0,
          lastConnectedAt: null,
        },
        nativeSessionId: 'native-target',
        attempt: 1,
        reconnecting: false,
        timer,
        hostKey: {
          requestId: 'hk-req-1',
          connectAttemptId: 'attempt-1',
          hostPattern: 'prod.test',
          algorithm: 'ssh-ed25519',
          publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
          fingerprintSha256: 'SHA256:test',
          knownAlgorithm: null,
          knownFingerprintSha256: null,
        },
        prompts: {
          requestId: 'prompt-req-1',
          name: 'Auth',
          instructions: '',
          prompts: [{ text: 'OTP:', echo: false }],
        },
        passwords: new Map([['host-1', 'secret-password']]),
        authHostId: 'host-1',
        jumpSessionIds: ['hop-outer', 'hop-inner'],
        passphrase: 'secret-passphrase',
        connecting: false,
        attemptAbort: abortController,
        connectAttemptId: null,
      };
      live.set(entry.id, entry);
      writeSession({
        id: entry.id,
        hostId: 'host-1',
        label: 'prod',
        target: 'alice@prod.test:22',
        startedAt: 1,
        phase: { kind: 'connected' },
        shellId: 'shell-1',
        nativeSessionId: 'native-target',
        pendingCommand: null,
      });
      adoptForwards(entry.id, 'native-target', [
        { forwardId: 'fwd-row-1', nativeForwardId: 'native-fwd-1', port: 8080 },
      ]);
      setIdleNotify(entry.id, true);
      setKeyAccessUnlocked(true);
      setCreatedKeyId('key-1');
      await recordSshSessionOwner('user-a');
      expect(secureStoreMock.items.get(SSH_SESSION_OWNER_KEY)).toBe('user-a');
      transfers.set('transfer-1', {
        id: 'transfer-1',
        sessionId: entry.id,
        kind: 'upload',
        name: 'file',
        remotePath: '/tmp/file',
        bytes: 0,
        total: null,
        status: 'active',
        code: null,
      });
      jobs.set('transfer-1', { controller: transferAbort });
      publishTransfers();
      fakeFs.state.cacheDirs.add('file:///cache/ssh-files');
      fakeFs.state.cacheDirs.add('file:///cache/ssh-file-previews');
      livePreviewUris.add('file:///cache/ssh-file-previews/preview-1.png');
      sshNativeMock.listSessions.mockResolvedValueOnce([
        {
          sessionId: 'native-untracked',
          appSessionId: 'ssh-stale',
          viaSessionId: null,
          host: 'old.test',
          port: 22,
          username: 'alice',
          shellIds: ['shell-untracked'],
          sftpIds: ['sftp-untracked'],
          forwardIds: ['native-fwd-untracked'],
        },
      ]);
      sshNativeMock.listForwards.mockResolvedValueOnce([
        {
          forwardId: 'native-fwd-untracked',
          sessionId: 'native-untracked',
          direction: 'local',
          bindHost: '127.0.0.1',
          bindPort: 9000,
          port: 9000,
        },
      ]);

      void clearSessionScopedState();

      // Synchronous JS teardown completes before returning.
      expect(live.size).toBe(0);
      expect(sessionList()).toEqual([]);
      expect(sessionById('ssh-app-1')).toBeNull();
      expect(forwardsSnapshot().size).toBe(0);
      expect(transfersSnapshot()).toEqual([]);
      expect(transferAbort.signal.aborted).toBe(true);
      expect(abortController.signal.aborted).toBe(true);
      expect(entry.timer).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      expect(entry.passwords.size).toBe(0);
      expect(entry.passphrase).toBeNull();
      expect(entry.hostKey).toBeNull();
      expect(entry.prompts).toBeNull();
      expect(isKeyAccessUnlocked()).toBe(false);
      expect(takeCreatedKeyId()).toBeNull();
      expect(livePreviewUris.size).toBe(0);
      expect(fakeFs.state.cacheDirs.size).toBe(0);
      expect(fakeFs.deleted).toContain('file:///cache/ssh-files');
      expect(fakeFs.deleted).toContain('file:///cache/ssh-file-previews');

      vi.advanceTimersByTime(60_000);
      expect(reconnectCallback).not.toHaveBeenCalled();

      await waitForSshClear();

      expect(sshNativeMock.answerHostKey).toHaveBeenCalledWith('hk-req-1', false);
      expect(sshNativeMock.answerPrompts).toHaveBeenCalledWith('prompt-req-1', null);
      expect(sshNativeMock.closeShell).toHaveBeenCalledWith('shell-1');
      expect(sshNativeMock.closeShell).toHaveBeenCalledWith('shell-untracked');
      expect(sshNativeMock.closeSftp).toHaveBeenCalledWith('sftp-untracked');
      expect(sshNativeMock.stopForwardById).toHaveBeenCalledWith('native-fwd-1');
      expect(sshNativeMock.stopForwardById).toHaveBeenCalledWith('native-fwd-untracked');
      expect(sshNativeMock.disconnect).toHaveBeenCalledWith('native-target');
      expect(sshNativeMock.disconnect).toHaveBeenCalledWith('hop-inner');
      expect(sshNativeMock.disconnect).toHaveBeenCalledWith('hop-outer');
      expect(sshNativeMock.disconnect).toHaveBeenCalledWith('native-untracked');
      expect(secureStoreMock.items.has(SSH_SESSION_OWNER_KEY)).toBe(false);
      expect(secureStoreMock.deleteItemAsync).toHaveBeenCalledWith(SSH_SESSION_OWNER_KEY);
    } finally {
      vi.useRealTimers();
    }
  });

  it('wipes persisted SSH rows at the account boundary', async () => {
    await seedPriorAccountSshRows();
    const seeded = readSshBackup(await sshDatabase());
    expect(seeded.keys[0]?.privateKeyOpenssh).toBe('prior-private-key');
    expect(seeded.keys[0]?.passphrase).toBe('prior-key-passphrase');
    expect(seeded.hosts[0]?.password).toBe('prior-host-password');

    void clearSessionScopedState();
    await waitForSshClear();

    expect(readSshBackup(await sshDatabase())).toEqual(EMPTY_SSH_BACKUP);
  });

  it('wipes persisted SSH rows on a signed-out launch', async () => {
    await seedPriorAccountSshRows();

    clearSystemSearchIndexOnSignedOutLaunch();
    await waitForSshClear();

    expect(readSshBackup(await sshDatabase())).toEqual(EMPTY_SSH_BACKUP);
  });

  it('keeps the SSH store wipe pending while locked and flushes it on the next open', async () => {
    await seedPriorAccountSshRows();
    const beforeLock = await sshDatabase();
    setProtectedDataAvailable(false);

    void clearSessionScopedState();
    await waitForSshClear();

    expect(readSshBackup(beforeLock).keys).toHaveLength(1);

    setProtectedDataAvailable(true);
    expect(readSshBackup(await sshDatabase())).toEqual(EMPTY_SSH_BACKUP);
  });

  it('reports a failed SSH store wipe and flushes it before the next open', async () => {
    await seedPriorAccountSshRows();
    encryptedKvMock.failOpen = true;

    void clearSessionScopedState();
    await waitForSshClear();

    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warning',
        tags: { 'error.subsystem': 'ssh', 'error.operation': 'clear-store' },
      })
    );

    encryptedKvMock.failOpen = false;
    expect(readSshBackup(await sshDatabase())).toEqual(EMPTY_SSH_BACKUP);
  });

  it('finishes an interrupted SSH store wipe on the next launch', async () => {
    await seedPriorAccountSshRows();
    encryptedKvMock.failOpen = true;

    await clearSshSessions();
    expect(secureStoreMock.items.has(SSH_STORE_CLEAR_PENDING_KEY)).toBe(true);

    _resetSshStoreClearStateForTests();
    encryptedKvMock.failOpen = false;

    expect(readSshBackup(await sshDatabase())).toEqual(EMPTY_SSH_BACKUP);
    expect(secureStoreMock.items.has(SSH_STORE_CLEAR_PENDING_KEY)).toBe(false);
  });

  it('rejects an account-switch clear when the pending marker cannot be stored', async () => {
    await seedPriorAccountSshRows();
    encryptedKvMock.failOpen = true;
    secureStoreMock.setItemAsync.mockRejectedValue(new Error('keychain unavailable'));

    await expect(clearSshSessions()).rejects.toThrow('keychain unavailable');

    encryptedKvMock.failOpen = false;
    secureStoreMock.setItemAsync.mockImplementation((key, value) => {
      secureStoreMock.items.set(key, value);
      return Promise.resolve();
    });
    expect(readSshBackup(await sshDatabase())).toEqual(EMPTY_SSH_BACKUP);
  });

  it('rejects an SSH database open whose auth epoch changed while opening', async () => {
    const gate = Promise.withResolvers<undefined>();
    encryptedKvMock.gate = gate.promise;

    const opening = sshDatabase();
    await Promise.resolve();
    bumpAuthEpoch();
    gate.resolve(undefined);

    await expect(opening).rejects.toThrow(/superseded by an account change/);
  });

  it('does not throw and disconnects remaining sessions when native SSH disconnect rejects', async () => {
    const makeEntry = (id: string, nativeSessionId: string): LiveSession => ({
      id,
      authEpoch: currentAuthEpoch(),
      host: {
        id: `host-${id}`,
        label: id,
        hostname: `${id}.test`,
        port: 22,
        username: 'alice',
        authMethod: 'password',
        password: null,
        keyId: null,
        jumpHostId: null,
        tmuxAttach: false,
        tmuxSessionName: null,
        sortOrder: 0,
        createdAt: 0,
        updatedAt: 0,
        lastConnectedAt: null,
      },
      nativeSessionId,
      attempt: 1,
      reconnecting: false,
      timer: null,
      hostKey: null,
      prompts: null,
      passwords: new Map(),
      authHostId: null,
      jumpSessionIds: [],
      passphrase: null,
      connecting: false,
      attemptAbort: null,
      connectAttemptId: null,
    });
    live.set('s1', makeEntry('s1', 'native-failing'));
    live.set('s2', makeEntry('s2', 'native-ok'));
    const first = live.get('s1');
    if (first !== undefined) {
      first.hostKey = {
        requestId: 'hk-failing',
        connectAttemptId: 'attempt-1',
        hostPattern: 's1.test',
        algorithm: 'ssh-ed25519',
        publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
        fingerprintSha256: 'SHA256:test',
        knownAlgorithm: null,
        knownFingerprintSha256: null,
      };
      first.prompts = {
        requestId: 'prompt-after-failing-hk',
        name: '',
        instructions: '',
        prompts: [{ text: 'Code:', echo: false }],
      };
    }
    writeSession({
      id: 's1',
      hostId: 'host-s1',
      label: 's1',
      target: 'alice@s1.test:22',
      startedAt: 1,
      phase: { kind: 'connected' },
      shellId: 'shell-failing',
      nativeSessionId: 'native-failing',
      pendingCommand: null,
    });
    sshNativeMock.answerHostKey.mockImplementationOnce(() => {
      throw new Error('host key already resolved');
    });
    sshNativeMock.closeShell.mockImplementationOnce(() => {
      throw new Error('shell already closed');
    });
    sshNativeMock.disconnect.mockImplementation(sessionId =>
      sessionId === 'native-failing'
        ? Promise.reject(new Error('native disconnect failed'))
        : Promise.resolve()
    );
    sshNativeMock.listSessions.mockResolvedValueOnce([
      {
        sessionId: 'native-failing',
        appSessionId: 's1',
        viaSessionId: null,
        host: 's1.test',
        port: 22,
        username: 'alice',
        shellIds: ['shell-retry'],
        sftpIds: ['sftp-retry'],
        forwardIds: [],
      },
    ]);

    expect(() => {
      void clearSessionScopedState();
    }).not.toThrow();

    await waitForSshClear();

    expect(live.size).toBe(0);
    expect(sessionList()).toEqual([]);
    expect(sshNativeMock.answerHostKey).toHaveBeenCalledWith('hk-failing', false);
    expect(sshNativeMock.answerPrompts).toHaveBeenCalledWith('prompt-after-failing-hk', null);
    expect(
      sshNativeMock.disconnect.mock.calls.filter(([id]) => id === 'native-failing')
    ).toHaveLength(2);
    expect(sshNativeMock.closeSftp).toHaveBeenCalledWith('sftp-retry');
    expect(sshNativeMock.disconnect).toHaveBeenCalledWith('native-ok');
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);
  });

  it('disconnects in-flight opening native sessions in reverse insertion order', async () => {
    const priorEpoch = currentAuthEpoch() - 1;
    openingNativeSessionIds.set('opening-hop-1', { appSessionId: 'app-1', authEpoch: priorEpoch });
    openingNativeSessionIds.set('opening-hop-2', { appSessionId: 'app-1', authEpoch: priorEpoch });

    void clearSessionScopedState();

    expect(openingNativeSessionIds.size).toBe(0);
    await waitForSshClear();
    expect(sshNativeMock.disconnect.mock.calls).toEqual([['opening-hop-2'], ['opening-hop-1']]);
  });

  it('drains in-flight native connect attempts before sweeping the registry', async () => {
    vi.useFakeTimers();
    const inFlight = Promise.withResolvers<string>();
    void trackInFlightConnect(inFlight.promise);
    let sweepStarted = false;
    sshNativeMock.listSessions.mockImplementationOnce(() => {
      sweepStarted = true;
      return Promise.resolve([]);
    });
    try {
      void clearSessionScopedState();
      await flushMicrotasks(50);
      expect(vi.getTimerCount()).toBe(1);
      expect(sweepStarted).toBe(false);

      inFlight.resolve('late-native-session');
      await flushMicrotasks(50);
      expect(sweepStarted).toBe(true);
    } finally {
      inFlight.resolve('late-native-session');
      await waitForSshClear();
      vi.useRealTimers();
    }
  });
});
