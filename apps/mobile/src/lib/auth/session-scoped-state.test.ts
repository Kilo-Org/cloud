/* eslint-disable max-lines -- one suite owns every member the account boundary clears */
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only graph guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setProtectedDataAvailable } from '@/lib/protected-data';

const nativeSearchMock = vi.hoisted(() => ({
  clearSystemSearchIndex: vi.fn<() => Promise<void>>(),
}));

const telemetryMock = vi.hoisted(() => ({
  captureTelemetry: vi.fn(),
}));

const recentPrsMock = vi.hoisted(() => ({
  clearRecentPrs: vi.fn<() => Promise<void>>(),
}));

const systemSearchCollectMock = vi.hoisted(() => ({
  clearRecentPrsCollectionCache: vi.fn(),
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

const replyDraftCacheMock = vi.hoisted(() => ({
  clearReplyDraftCache: vi.fn(),
}));

const startAgentRuntimeMock = vi.hoisted(() => ({
  rotateKey: vi.fn(),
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

// The transfer module imports safe cache naming, which reaches the
// expo-sharing native module; this suite only exercises transfer retry metadata.
vi.mock('@/lib/share-remote-file', () => ({ getSafeCacheFilename: () => 'file' }));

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
vi.mock('@/lib/system-search-collect', () => systemSearchCollectMock);

// The draft map has no reader outside a mounted form, so the boundary's call is
// spied here; the store's own behavior is pinned in `lib/form-draft.mounted.test.tsx`.
vi.mock('@/lib/form-draft', () => formDraftMock);
vi.mock('@/lib/persist/reply-draft-cache', () => replyDraftCacheMock);

// The retained merge intent keys live in a module-level store; the boundary's
// call is spied here and the store's own behavior is pinned in
// `lib/operation-key-store.test.ts`.
vi.mock('@/lib/pr-review/merge/pr-merge-operation-key', () => mergeOperationKeyMock);

// The headless start-agent runtime's native module graph is loaded lazily on
// the action path; its operation key lives in a dependency-light module the
// boundary imports directly.
vi.mock('@/lib/app-actions/start-agent-operation-key', () => startAgentRuntimeMock);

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
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { beginTodoStart, getTodoStartsSnapshot } from '@/lib/todos/todo-start-store';
import { setCreatedKeyId, takeCreatedKeyId } from '@/lib/ssh/created-key';
import { livePreviewUris } from '@/lib/ssh/files/cache-cleanup';
import {
  clearAllTransfers,
  publishTransfers,
  transfers,
  transfersSnapshot,
} from '@/lib/ssh/files/transfers-state';
import { retryTransfer } from '@/lib/ssh/files/transfers';
import {
  adoptForwards,
  clearAllSessionForwards,
  forwardsSnapshot,
} from '@/lib/ssh/forwards-runtime';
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
import {
  PENDING_CLEAR_REGISTRY_KEY,
  SSH_SESSION_OWNER_KEY,
  SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY,
} from '@/lib/storage-keys';
import { resetPendingClearRegistryCache } from '@/lib/hooks/pending-clear-registry';
import {
  _resetNotificationDismissalStateForTests,
  clearSessionScopedState,
  clearSystemSearchIndexOnSignedOutLaunch,
  hasPendingNotificationDismissal,
  isNotificationDismissalFailure,
  retryPendingNotificationDismissal,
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
import {
  clearDiffFileSliceCache,
  diffFileSliceCacheStatsForTests,
  getOrBuildDiffFileSlice,
} from '@/lib/pr-review/diff/pr-diff-file-slice-cache';
import {
  buildSideBySideRows,
  clearSideBySideRowCache,
  sideBySideRowCacheStatsForTests,
} from '@/lib/pr-review/diff/side-by-side';
import { prLinkDraft } from '@/lib/pr-review/pr-link-draft';
import {
  captureUgcTermsAcceptanceFence,
  clearUgcTermsAcceptanceCache,
  hasAcceptedUgcTermsCached,
  markUgcTermsAcceptanceCached,
} from '@/lib/pr-review/ugc-terms-cache';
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
  clearLiveSessionFilterCache: vi.fn(),
  clearProjectOptionCache: vi.fn(),
  forgetMcpState: vi.fn(),
  waitForMcpStateClears: vi.fn<() => Promise<void>>(),
  clearFilePartCache: vi.fn(),
  clearDocumentPreviewCache: vi.fn(),
  clearCondenseTranscriptCache: vi.fn(),
  clearMarkdownImageConfirmMemory: vi.fn(),
  clearSessionAutoApprove: vi.fn(),
  clearUserSessionTitles: vi.fn(),
  clearToolCardImageCache: vi.fn(),
  clearTrustedHosts: vi.fn(),
  waitForTrustedHostsClear: vi.fn<() => Promise<void>>(),
  clearTrustedImageHosts: vi.fn(),
  waitForTrustedImageHostsClear: vi.fn<() => Promise<void>>(),
  clearReviewConfigSaveSenders: vi.fn(),
  clearLauncherSurfaces: vi.fn(),
  clearLastOpenedSession: vi.fn(),
  waitForLastOpenedSessionClear: vi.fn<() => Promise<void>>(),
  clearLastRoute: vi.fn(),
  waitForLastRouteClear: vi.fn<() => Promise<void>>(),
  notifyArtifactsChanged: vi.fn(),
  setArtifactsProviderFenced: vi.fn(),
  isArtifactsProviderFenced: vi.fn<() => boolean>(),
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
vi.mock('@/lib/document-preview', () => ({
  clearDocumentPreviewCache: mocks.clearDocumentPreviewCache,
}));
// The derived live-session search cache is account-scoped memory; the boundary's
// call is observed through this spy, and the filter suite pins what it caches.
vi.mock('@/components/agents/live-session-filters', () => ({
  clearLiveSessionFilterCache: mocks.clearLiveSessionFilterCache,
}));
vi.mock('@/components/agents/session-list-helpers', () => ({
  clearProjectOptionCache: mocks.clearProjectOptionCache,
}));
vi.mock('@/components/agents/markdown-image-confirm', () => ({
  clearMarkdownImageConfirmMemory: mocks.clearMarkdownImageConfirmMemory,
}));
vi.mock('@/components/agents/session-auto-approve', () => ({
  clearSessionAutoApprove: mocks.clearSessionAutoApprove,
}));
vi.mock('@/components/agents/session-transcript', () => ({
  clearCondenseTranscriptCache: mocks.clearCondenseTranscriptCache,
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
// Account-boundary MCP teardown is centralized in sign-out; its own suite pins
// the full set of caches and stores it clears, while the cold-launch test below
// observes the shared durable clears it re-runs.
vi.mock('@/lib/chat/sign-out', () => ({
  forgetMcpState: mocks.forgetMcpState,
  waitForMcpStateClears: mocks.waitForMcpStateClears,
}));
// The unified debounced review-config send registry owns general config,
// repository-selection, and council state, so the boundary suite observes one
// clear through this spy.
vi.mock('@/lib/hooks/review-config-save-senders', () => ({
  clearReviewConfigSaveSenders: mocks.clearReviewConfigSaveSenders,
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
  setArtifactsProviderFenced: mocks.setArtifactsProviderFenced,
  isArtifactsProviderFenced: mocks.isArtifactsProviderFenced,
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
  replyDraftCacheMock.clearReplyDraftCache,
  mocks.clearLiveSessionFilterCache,
  mocks.clearProjectOptionCache,
  mocks.clearToolCardImageCache,
  mocks.clearFilePartCache,
  mocks.clearDocumentPreviewCache,
  mocks.clearCondenseTranscriptCache,
  mocks.clearClipboardImages,
  mocks.clearSessionAutoApprove,
  mocks.clearUserSessionTitles,
  mocks.forgetMcpState,
  mocks.clearReviewConfigSaveSenders,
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

function hasStoredNotificationDismissalMarker(): boolean {
  const raw = secureStoreMock.items.get(PENDING_CLEAR_REGISTRY_KEY);
  if (raw === undefined) {
    return false;
  }
  const parsed = JSON.parse(raw) as { keys?: string[] };
  return parsed.keys?.includes('delivered-notifications') ?? false;
}

beforeEach(async () => {
  vi.clearAllMocks();
  _resetNotificationDismissalStateForTests();
  clearDiffFileSliceCache();
  clearSideBySideRowCache();
  clearHighlightCacheForTests();
  clearUgcTermsAcceptanceCache();
  _resetNeedsInputReplyDraftForTests();
  resetSelectedBranchOverrides();
  clearAllMergePartialSuccess();
  prDiffSelectionSlot.clearAll();
  notificationsMock.dismissAllNotificationsAsync.mockResolvedValue(undefined);
  notificationsMock.dismissNotificationAsync.mockResolvedValue(undefined);
  notificationsMock.getPresentedNotificationsAsync.mockResolvedValue([]);
  mocks.waitForMcpStateClears.mockResolvedValue(undefined);
  mocks.waitForTrustedHostsClear.mockResolvedValue(undefined);
  mocks.waitForTrustedImageHostsClear.mockResolvedValue(undefined);
  mocks.waitForLastOpenedSessionClear.mockResolvedValue(undefined);
  mocks.waitForLastRouteClear.mockResolvedValue(undefined);
  mocks.isArtifactsProviderFenced.mockReturnValue(false);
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
  resetPendingClearRegistryCache();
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

  it('reports a failed dismissal, falls back per notification, and completes when every notification is dismissed', async () => {
    const failure = new Error('notification shade unavailable');
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockResolvedValueOnce([
      { request: { identifier: 'notification-a' } },
      { request: { identifier: 'notification-b' } },
    ]);

    const clearing = clearSessionScopedState();
    expect(notificationsMock.dismissAllNotificationsAsync).toHaveBeenCalledTimes(1);
    await expect(clearing).resolves.toBeUndefined();

    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'notifications', 'error.operation': 'dismiss-all' },
    });
    expect(notificationsMock.getPresentedNotificationsAsync).toHaveBeenCalledTimes(1);
    expect(notificationsMock.dismissNotificationAsync).toHaveBeenCalledWith('notification-a');
    expect(notificationsMock.dismissNotificationAsync).toHaveBeenCalledWith('notification-b');
    expect(recentPrsMock.clearRecentPrs).toHaveBeenCalledTimes(1);
    expect(hasStoredNotificationDismissalMarker()).toBe(false);
    await expect(hasPendingNotificationDismissal()).resolves.toBe(false);
  });

  it('clears the pending notification-dismissal marker after a later successful dismissal', async () => {
    const failure = new Error('notification shade unavailable');
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockRejectedValueOnce(
      new Error('presented notifications unavailable')
    );
    await expect(clearSessionScopedState()).rejects.toBe(failure);
    expect(hasStoredNotificationDismissalMarker()).toBe(true);

    await clearSessionScopedState();

    expect(hasStoredNotificationDismissalMarker()).toBe(false);
  });

  it('reports a synchronous dismissal throw, falls back, and records the pending marker when the fallback fails', async () => {
    const failure = new Error('native notification module unavailable');
    notificationsMock.dismissAllNotificationsAsync.mockImplementationOnce(() => {
      throw failure;
    });
    notificationsMock.getPresentedNotificationsAsync.mockRejectedValueOnce(
      new Error('presented notifications unavailable')
    );

    await expect(clearSessionScopedState()).rejects.toBe(failure);

    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'notifications', 'error.operation': 'dismiss-all' },
    });
    expect(notificationsMock.getPresentedNotificationsAsync).toHaveBeenCalledTimes(1);
    expect(hasStoredNotificationDismissalMarker()).toBe(true);
  });

  it('reports a refused pending marker write and leaves the dismissal pending', async () => {
    const failure = new Error('notification shade unavailable');
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockRejectedValueOnce(
      new Error('presented notifications unavailable')
    );
    const originalWrite = secureStoreMock.setItemAsync.getMockImplementation();
    secureStoreMock.setItemAsync.mockImplementation(async (key, value) => {
      if (key === PENDING_CLEAR_REGISTRY_KEY) {
        throw new Error('keychain refused');
      }
      await originalWrite?.(key, value);
    });
    setProtectedDataAvailable(false);
    try {
      await expect(clearSessionScopedState()).rejects.toBe(failure);
    } finally {
      setProtectedDataAvailable(true);
      if (originalWrite !== undefined) {
        secureStoreMock.setItemAsync.mockImplementation(originalWrite);
      }
    }

    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
      error: expect.any(Error),
      level: 'warning',
      tags: { 'error.subsystem': 'notifications', 'error.operation': 'persist-pending' },
    });
    expect(hasStoredNotificationDismissalMarker()).toBe(false);
    await expect(hasPendingNotificationDismissal()).resolves.toBe(true);
  });

  it('reports a refused pending marker removal and keeps the dismissal pending', async () => {
    const failure = new Error('notification shade unavailable');
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockRejectedValueOnce(
      new Error('presented notifications unavailable')
    );
    await expect(clearSessionScopedState()).rejects.toBe(failure);
    expect(hasStoredNotificationDismissalMarker()).toBe(true);
    telemetryMock.captureTelemetry.mockClear();

    const originalDelete = secureStoreMock.deleteItemAsync.getMockImplementation();
    secureStoreMock.deleteItemAsync.mockImplementation(async key => {
      if (key === PENDING_CLEAR_REGISTRY_KEY) {
        throw new Error('keychain refused');
      }
      await originalDelete?.(key);
    });
    setProtectedDataAvailable(false);
    try {
      await expect(clearSessionScopedState()).resolves.toBeUndefined();
    } finally {
      setProtectedDataAvailable(true);
      if (originalDelete !== undefined) {
        secureStoreMock.deleteItemAsync.mockImplementation(originalDelete);
      }
    }

    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
      error: expect.any(Error),
      level: 'warning',
      tags: { 'error.subsystem': 'notifications', 'error.operation': 'clear-pending' },
    });
    expect(hasStoredNotificationDismissalMarker()).toBe(true);
    await expect(hasPendingNotificationDismissal()).resolves.toBe(true);
  });

  it('reports an unreadable pending marker and keeps the dismissal pending', async () => {
    const failure = new Error('notification shade unavailable');
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockRejectedValueOnce(
      new Error('presented notifications unavailable')
    );
    await expect(clearSessionScopedState()).rejects.toBe(failure);
    expect(hasStoredNotificationDismissalMarker()).toBe(true);
    _resetNotificationDismissalStateForTests();
    resetPendingClearRegistryCache();
    telemetryMock.captureTelemetry.mockClear();

    const originalRead = secureStoreMock.getItemAsync.getMockImplementation();
    secureStoreMock.getItemAsync.mockImplementation(async key => {
      if (key === PENDING_CLEAR_REGISTRY_KEY) {
        throw new Error('keychain unavailable');
      }
      const value = await originalRead?.(key);
      return value ?? null;
    });
    setProtectedDataAvailable(false);
    try {
      await expect(clearSessionScopedState()).resolves.toBeUndefined();
    } finally {
      setProtectedDataAvailable(true);
      if (originalRead !== undefined) {
        secureStoreMock.getItemAsync.mockImplementation(originalRead);
      }
    }

    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
      error: expect.any(Error),
      level: 'warning',
      tags: { 'error.subsystem': 'notifications', 'error.operation': 'clear-pending' },
    });
    expect(hasStoredNotificationDismissalMarker()).toBe(true);
    await expect(hasPendingNotificationDismissal()).resolves.toBe(true);
  });

  it('reports fallback enumeration and per-notification failures while keeping the marker', async () => {
    const failure = new Error('notification shade unavailable');
    const presentedFailure = new Error('presented notifications unavailable');
    const dismissFailure = new Error('single dismissal unavailable');
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockRejectedValueOnce(presentedFailure);

    await expect(clearSessionScopedState()).rejects.toBe(failure);
    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
      error: presentedFailure,
      level: 'warning',
      tags: { 'error.subsystem': 'notifications', 'error.operation': 'get-presented' },
    });
    expect(hasStoredNotificationDismissalMarker()).toBe(true);

    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockResolvedValueOnce([
      { request: { identifier: 'notification-a' } },
    ]);
    notificationsMock.dismissNotificationAsync.mockRejectedValueOnce(dismissFailure);

    await expect(clearSessionScopedState()).rejects.toBe(failure);
    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
      error: dismissFailure,
      level: 'warning',
      tags: { 'error.subsystem': 'notifications', 'error.operation': 'dismiss-fallback' },
    });
    expect(hasStoredNotificationDismissalMarker()).toBe(true);
  });

  it('clears an older failure marker when a newer dismissal succeeds before fallback finishes', async () => {
    const failure = new Error('notification shade unavailable');
    const presented = Promise.withResolvers<{ request: { identifier: string } }[]>();
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockReturnValueOnce(presented.promise);

    const first = clearSessionScopedState();
    await flushMicrotasks(3);
    expect(hasStoredNotificationDismissalMarker()).toBe(true);

    const second = clearSessionScopedState();
    await second;
    presented.resolve([]);
    await expect(first).resolves.toBeUndefined();

    expect(hasStoredNotificationDismissalMarker()).toBe(false);
  });

  it('keeps a newer failure marker when an older dismissal resolves later', async () => {
    const failure = new Error('notification shade unavailable');
    const firstDismissal = Promise.withResolvers<undefined>();
    notificationsMock.dismissAllNotificationsAsync.mockReturnValueOnce(firstDismissal.promise);
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockRejectedValueOnce(
      new Error('presented notifications unavailable')
    );

    const first = clearSessionScopedState();
    await flushMicrotasks(3);
    const second = clearSessionScopedState();
    await expect(second).rejects.toBe(failure);
    expect(hasStoredNotificationDismissalMarker()).toBe(true);

    firstDismissal.resolve(undefined);
    await expect(first).resolves.toBeUndefined();

    expect(hasStoredNotificationDismissalMarker()).toBe(true);
    await expect(hasPendingNotificationDismissal()).resolves.toBe(true);
  });

  it('does not report a stale pending marker while a newer dismissal is removing it', async () => {
    const failure = new Error('notification shade unavailable');
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockRejectedValueOnce(
      new Error('presented notifications unavailable')
    );
    await expect(clearSessionScopedState()).rejects.toBe(failure);
    expect(hasStoredNotificationDismissalMarker()).toBe(true);

    const deletionStarted = Promise.withResolvers<undefined>();
    const releaseDeletion = Promise.withResolvers<undefined>();
    const originalDelete = secureStoreMock.deleteItemAsync.getMockImplementation();
    secureStoreMock.deleteItemAsync.mockImplementation(async key => {
      if (key === PENDING_CLEAR_REGISTRY_KEY) {
        deletionStarted.resolve(undefined);
        await releaseDeletion.promise;
      }
      await originalDelete?.(key);
    });

    try {
      const clearing = clearSessionScopedState();
      await deletionStarted.promise;
      const pendingDuringRemoval = hasPendingNotificationDismissal();
      releaseDeletion.resolve(undefined);
      await clearing;
      await expect(pendingDuringRemoval).resolves.toBe(false);
      await expect(hasPendingNotificationDismissal()).resolves.toBe(false);
    } finally {
      if (originalDelete !== undefined) {
        secureStoreMock.deleteItemAsync.mockImplementation(originalDelete);
      }
    }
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
      { platform: 'github', owner: 'acme', repo: 'private', number: 1 },
      { reason: 'branch delete failed' }
    );

    void clearSessionScopedState();

    expect(highlightCacheStatsForTests()).toEqual({ entries: 0, characters: 0 });
    expect(peekNeedsInputReplyDraft('ses_a')).toBeNull();
    expect(prLinkDraft.text).toBe('');
    expect(getSelectedBranchOverride(repository)).toBeNull();
    expect(prDiffSelectionSlot.get('acme/private#1')).toBeUndefined();
    expect(
      consumeMergePartialSuccess({
        platform: 'github',
        owner: 'acme',
        repo: 'private',
        number: 1,
      })
    ).toBeNull();
  });

  it('drops cached accepted UGC Terms status at the account boundary', () => {
    const fence = captureUgcTermsAcceptanceFence();
    markUgcTermsAcceptanceCached({
      userId: 'acct-a',
      termsVersion: 'v1',
      fence,
    });
    expect(hasAcceptedUgcTermsCached('acct-a', 'v1')).toBe(true);

    void clearSessionScopedState();

    expect(hasAcceptedUgcTermsCached('acct-a', 'v1')).toBe(false);
  });

  it('clears cached diff file slices', () => {
    const file = {
      path: 'a.ts',
      previousPath: null,
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch: null,
      patchMissing: true,
    };
    getOrBuildDiffFileSlice({
      file,
      expanded: false,
      viewMode: 'unified',
      source: { kind: 'session' },
      now: Date.now(),
      build: () => [
        {
          kind: 'file-header',
          key: 'file-header:a.ts',
          file,
          expanded: false,
          hasDiff: false,
        },
      ],
    });
    expect(diffFileSliceCacheStatsForTests()).toEqual({ entries: 1, items: 1 });

    void clearSessionScopedState();

    expect(diffFileSliceCacheStatsForTests()).toEqual({ entries: 0, items: 0 });
  });

  it('clears cached side-by-side diff rows', () => {
    const hunk = {
      header: '@@ -1,1 +1,1 @@',
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 1,
      lines: [
        {
          type: 'context' as const,
          oldLine: 1,
          newLine: 1,
          text: 'private diff line',
          noNewlineAtEndOfFile: false,
        },
      ],
    };
    const first = buildSideBySideRows(hunk);
    expect(sideBySideRowCacheStatsForTests().entries).toBe(1);

    void clearSessionScopedState();

    expect(sideBySideRowCacheStatsForTests()).toEqual({ entries: 0, rows: 0, characters: 0 });
    expect(buildSideBySideRows(hunk)).not.toBe(first);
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
      mocks.waitForMcpStateClears,
      mocks.waitForLastOpenedSessionClear,
      mocks.waitForLastRouteClear,
    ]) {
      expect(wait).toHaveBeenCalledTimes(1);
    }
    expect(mocks.forgetMcpState).toHaveBeenCalledTimes(1);
  });

  it('drops the stored PR recents the index folds into every document set', () => {
    void clearSessionScopedState();
    expect(recentPrsMock.clearRecentPrs).toHaveBeenCalledTimes(1);
    expect(systemSearchCollectMock.clearRecentPrsCollectionCache).toHaveBeenCalledTimes(1);
  });

  it('drops the open preview, the typed PR link and the merge results', () => {
    const ref = { platform: 'github', owner: 'octocat', repo: 'hello', number: 1 } as const;
    openSessionPreviewStore({
      sessionId: 'ses_1',
      title: 'Private title',
      initialRenameValue: '',
      live: false,
      status: null,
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

  it('keeps clearing after a staged-share clear throws', async () => {
    shareMock.clearAccountStagedSharePayloads.mockImplementationOnce(() => {
      throw new Error('share store unavailable');
    });

    await expect(clearSessionScopedState()).resolves.toBeUndefined();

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

  it('drops the stored system search organization evidence', async () => {
    secureStoreMock.items.set(
      SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY,
      JSON.stringify({ version: 1, organizations: ['org-1'] })
    );

    await clearSessionScopedState();

    expect(secureStoreMock.items.has(SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY)).toBe(false);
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

  it('starts the native clear synchronously, reports its rejection, clears everything else, and rejects', async () => {
    const failure = new Error('The system search index failed with code 2.');
    nativeSearchMock.clearSystemSearchIndex.mockRejectedValue(failure);

    const clearing = clearSessionScopedState();
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);

    await expect(clearing).rejects.toBe(failure);
    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'system-search', 'error.operation': 'clear' },
      fingerprint: ['system-search', 'clear'],
    });
    expect(sessionCatalogMock.clearNativeSessionCatalog).toHaveBeenCalledTimes(1);
    expect(mocks.resetArtifactMirrorSyncState).toHaveBeenCalledTimes(1);
  });

  it('rejects when the native clear throws synchronously and still clears the rest', async () => {
    const failure = new Error('The system search index refused the clear.');
    nativeSearchMock.clearSystemSearchIndex.mockImplementationOnce(() => {
      throw failure;
    });

    const clearing = clearSessionScopedState();
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);

    await expect(clearing).rejects.toBe(failure);
    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'system-search', 'error.operation': 'clear' },
      fingerprint: ['system-search', 'clear'],
    });
    expect(sessionCatalogMock.clearNativeSessionCatalog).toHaveBeenCalledTimes(1);
    expect(mocks.resetArtifactMirrorSyncState).toHaveBeenCalledTimes(1);
  });

  it('rejects an unanswered native clear without reporting it and keeps clearing', async () => {
    const timeout = Object.assign(new Error('The system search index did not respond.'), {
      code: 'ERR_SYSTEM_SEARCH_TIMEOUT',
    });
    nativeSearchMock.clearSystemSearchIndex.mockRejectedValue(timeout);

    await expect(clearSessionScopedState()).rejects.toBe(timeout);
    expect(sessionCatalogMock.clearNativeSessionCatalog).toHaveBeenCalledTimes(1);
    expect(mocks.resetArtifactMirrorSyncState).toHaveBeenCalledTimes(1);
    expect(telemetryMock.captureTelemetry).not.toHaveBeenCalled();
  });
});

describe('isNotificationDismissalFailure', () => {
  it('classifies a failed notification dismissal rejection', async () => {
    const failure = new Error('notification shade unavailable');
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockRejectedValueOnce(
      new Error('presented notifications unavailable')
    );

    let thrown: unknown = undefined;
    try {
      await clearSessionScopedState();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(failure);
    expect(isNotificationDismissalFailure(thrown)).toBe(true);
  });

  it('does not classify a search-index clear rejection', async () => {
    const failure = new Error('The system search index failed with code 2.');
    nativeSearchMock.clearSystemSearchIndex.mockRejectedValueOnce(failure);

    let thrown: unknown = undefined;
    try {
      await clearSessionScopedState();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(failure);
    expect(isNotificationDismissalFailure(thrown)).toBe(false);
  });
});

describe('hasPendingNotificationDismissal', () => {
  it('reads a persisted pending marker after a cold start', async () => {
    const failure = new Error('notification shade unavailable');
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockRejectedValueOnce(
      new Error('presented notifications unavailable')
    );
    await expect(clearSessionScopedState()).rejects.toBe(failure);
    _resetNotificationDismissalStateForTests();

    await expect(hasPendingNotificationDismissal()).resolves.toBe(true);
  });

  it('returns false when the persisted registry is unreadable', async () => {
    secureStoreMock.getItemAsync.mockRejectedValueOnce(new Error('keychain unavailable'));

    await expect(hasPendingNotificationDismissal()).resolves.toBe(false);
  });
});

describe('retryPendingNotificationDismissal', () => {
  it('does not call any OS notification API when no pending marker is stored', async () => {
    await retryPendingNotificationDismissal();

    expect(notificationsMock.dismissAllNotificationsAsync).not.toHaveBeenCalled();
    expect(notificationsMock.getPresentedNotificationsAsync).not.toHaveBeenCalled();
    expect(notificationsMock.dismissNotificationAsync).not.toHaveBeenCalled();
  });

  it('retries dismissal and clears the stored marker', async () => {
    const failure = new Error('notification shade unavailable');
    notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(failure);
    notificationsMock.getPresentedNotificationsAsync.mockRejectedValueOnce(
      new Error('presented notifications unavailable')
    );
    await expect(clearSessionScopedState()).rejects.toBe(failure);
    expect(hasStoredNotificationDismissalMarker()).toBe(true);
    notificationsMock.dismissAllNotificationsAsync.mockClear();

    await retryPendingNotificationDismissal();

    expect(notificationsMock.dismissAllNotificationsAsync).toHaveBeenCalledTimes(1);
    expect(hasStoredNotificationDismissalMarker()).toBe(false);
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
      mocks.forgetMcpState,
      mocks.clearUserSessionTitles,
      mocks.clearLastOpenedSession,
      mocks.clearLastRoute,
    ]) {
      expect(clear).toHaveBeenCalledTimes(1);
    }
    for (const wait of [
      mocks.waitForTrustedHostsClear,
      mocks.waitForTrustedImageHostsClear,
      mocks.waitForMcpStateClears,
      mocks.waitForLastOpenedSessionClear,
      mocks.waitForLastRouteClear,
    ]) {
      expect(wait).toHaveBeenCalledTimes(1);
    }
  });

  it('re-runs the App Intents catalog clear for the signed-out launch', () => {
    // The teardown fired its clear without awaiting it; a process killed before
    // it landed would otherwise leave the previous account's sessions named by
    // Siri for the whole signed-out window.
    clearSystemSearchIndexOnSignedOutLaunch();
    expect(sessionCatalogMock.clearNativeSessionCatalog).toHaveBeenCalledTimes(1);
  });

  it('re-runs the stored system search organization evidence delete for the signed-out launch', async () => {
    secureStoreMock.items.set(
      SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY,
      JSON.stringify({ version: 1, organizations: ['org-1'] })
    );

    clearSystemSearchIndexOnSignedOutLaunch();

    await vi.waitFor(() => {
      expect(secureStoreMock.items.has(SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY)).toBe(false);
    });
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

  it('does not leave a notification-dismissal failure unhandled during the signed-out launch', async () => {
    const unhandled = vi.fn();
    const onUnhandled = () => {
      unhandled();
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      notificationsMock.dismissAllNotificationsAsync.mockRejectedValueOnce(
        new Error('notification shade unavailable')
      );
      notificationsMock.getPresentedNotificationsAsync.mockRejectedValueOnce(
        new Error('presented notifications unavailable')
      );

      clearSystemSearchIndexOnSignedOutLaunch();
      await vi.waitFor(() => {
        expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith(
          expect.objectContaining({
            level: 'warning',
            tags: { 'error.subsystem': 'notifications', 'error.operation': 'dismiss-all' },
          })
        );
      });
      await flushMicrotasks(5);

      expect(unhandled).not.toHaveBeenCalled();
      expect(hasStoredNotificationDismissalMarker()).toBe(true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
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

  it('still deletes the mirror and reaps when an earlier member throws', async () => {
    mocks.clearTrustedHosts.mockImplementationOnce(() => {
      throw new Error('secure store unavailable');
    });

    await expect(clearSessionScopedState()).resolves.toBeUndefined();

    expect(fakeFs.deleted).toEqual([MIRROR_ROOT_URI]);
    expect(mocks.reapTempFiles).toHaveBeenCalledWith({ all: true });
    expect(recentPrsMock.clearRecentPrs).toHaveBeenCalledTimes(1);
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);
  });

  it('still reaps when the sync-engine memo reset throws', async () => {
    mocks.resetArtifactMirrorSyncState.mockImplementationOnce(() => {
      throw new Error('engine memo held');
    });

    await expect(clearSessionScopedState()).resolves.toBeUndefined();

    expect(fakeFs.deleted).toEqual([MIRROR_ROOT_URI]);
    expect(mocks.reapTempFiles).toHaveBeenCalledWith({ all: true });
    expect(recentPrsMock.clearRecentPrs).toHaveBeenCalledTimes(1);
    expect(nativeSearchMock.clearSystemSearchIndex).toHaveBeenCalledTimes(1);
  });

  it('still clears PR recents and OS search when temp-file cleanup throws', async () => {
    mocks.reapTempFiles.mockImplementationOnce(() => {
      throw new Error('temp files unavailable');
    });

    await expect(clearSessionScopedState()).resolves.toBeUndefined();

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

  it('drops in-flight to-do start admissions and invalidates their tokens on sign-out', async () => {
    const attempt = beginTodoStart('session-scoped-todo');
    expect(attempt).not.toBeNull();
    if (attempt === null) {
      return;
    }
    expect(getTodoStartsSnapshot().states.get('session-scoped-todo')?.status).toBe('pending');

    await clearSessionScopedState();

    expect(getTodoStartsSnapshot().states.size).toBe(0);
    expect(attempt.owns()).toBe(false);
    const newer = beginTodoStart('session-scoped-todo');
    expect(newer).not.toBeNull();
    expect(attempt.abandon()).toBe(false);
    expect(newer?.owns()).toBe(true);
    newer?.abandon();
    expect(getTodoStartsSnapshot().states.size).toBe(0);
  });

  it('drops the typed profile form drafts, including their secrets', () => {
    void clearSessionScopedState();

    expect(formDraftMock.clearFormDrafts).toHaveBeenCalled();
  });

  it('drops the retained merge intent keys, so no merge replays across accounts', () => {
    void clearSessionScopedState();

    expect(mergeOperationKeyMock.clearMergeOperationKeys).toHaveBeenCalled();
  });

  it('rotates the headless start-agent operation key, so no start replays across accounts', () => {
    void clearSessionScopedState();

    expect(startAgentRuntimeMock.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('imports the headless key without loading the native start-agent runtime at startup', () => {
    const source = readFileSync(new URL('session-scoped-state.ts', import.meta.url), 'utf8');

    expect(source).not.toMatch(/from '@\/lib\/app-actions\/start-agent-runtime'/);
  });

  it('clears failed SFTP transfer retry metadata synchronously at sign-out', async () => {
    transfers.set('transfer-failed', {
      transfer: {
        id: 'transfer-failed',
        sessionId: 'ssh-app-1',
        kind: 'upload',
        name: 'file',
        remotePath: '/tmp/file',
        bytes: 0,
        total: null,
        status: 'failed',
        code: null,
      },
      target: { sftpId: 'sftp-old', localUri: 'file://upload' },
      controller: null,
    });
    publishTransfers();

    void clearSessionScopedState();

    expect(transfersSnapshot()).toEqual([]);
    retryTransfer('transfer-failed', 'sftp-new');
    retryTransfer('transfer-failed');
    await Promise.resolve();
    expect(sshNativeMock.upload).not.toHaveBeenCalled();
    expect(transfersSnapshot()).toEqual([]);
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
        transfer: {
          id: 'transfer-1',
          sessionId: entry.id,
          kind: 'upload',
          name: 'file',
          remotePath: '/tmp/file',
          bytes: 0,
          total: null,
          status: 'active',
          code: null,
        },
        target: { sftpId: 'sftp-active', localUri: 'file://upload' },
        controller: transferAbort,
      });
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
