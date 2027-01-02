/* eslint-disable require-await, @typescript-eslint/require-await -- the fake KV factories settle without await because they resolve immediately */
// Mounted coverage for batched reply-draft loading: expanded discussion
// threads share one encrypted-KV batch read, warm remounts skip storage, and
// provider/account scopes stay isolated.

import { createElement } from 'react';
import { type AlertButton } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { act } from '@/test/renderer';

import { ReplyInput } from './reply-input';
import { field, mount, typeBody, unmountAll } from './reply-input.test-helpers';
import { type useReplyToCommentMutation } from '@/lib/pr-review/discussion/use-review-discussion-mutations';
import { providerPrRefKey, ProviderPrScopeProvider } from '@/lib/pr-review/provider-pr-ref';
import { prReplyDraftKey, resetDraftTimersForTests } from '@/lib/persist/drafts';
import { resetReplyDraftCacheForTests } from '@/lib/persist/reply-draft-cache';
import { clearUgcTermsAcceptanceCache } from '@/lib/pr-review/ugc-terms-cache';

type ReplyMutation = ReturnType<typeof useReplyToCommentMutation>;

vi.hoisted(() => {
  Object.assign(globalThis, { __DEV__: false });
});

const kvStore = new Map<string, { scope: string; k: string; v: string; updatedAt: number }>();
let nextUpdatedAt = 1;

function isMockStorageEnvironmentError(value: unknown): boolean {
  const signals = ['SQLITE_FULL', 'database or disk is full', 'SQLITE_READONLY'];
  let current: unknown = value;
  for (let depth = 0; current instanceof Error && depth < 4; depth += 1) {
    const candidate = current;
    if (signals.some(signal => candidate.message.includes(signal))) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

function storageKey(scope: string, k: string): string {
  return `${scope}\u0000${k}`;
}

function seedStoredValue(scope: string, k: string, v: string): void {
  kvStore.set(storageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
  nextUpdatedAt += 1;
}

const { alert, gate, connectivity, termsStatus, currentUser, kvMock } = vi.hoisted(() => ({
  alert: vi.fn<(title: string, message?: string, buttons?: AlertButton[]) => void>(),
  gate: { status: vi.fn<() => Promise<{ accepted: boolean; currentVersion: string }>>() },
  connectivity: { value: 'online' },
  termsStatus: { accept: vi.fn<() => Promise<unknown>>() },
  currentUser: { userId: 'u1' as string, isLoading: false },
  kvMock: {
    isStorageEnvironmentError: vi.fn(isMockStorageEnvironmentError),
    getItem: vi.fn(async (_scope: string, _k: string): Promise<string | null> => null),
    getItems: vi.fn(
      async (_scope: string, _keys: readonly string[]): Promise<Map<string, string>> => new Map()
    ),
    setItem: vi.fn(async (_scope: string, _k: string, _v: string): Promise<void> => undefined),
    removeItem: vi.fn(async (_scope: string, _k: string): Promise<void> => undefined),
    removeItems: vi.fn(
      async (_scope: string, _keys: readonly string[]): Promise<void> => undefined
    ),
    listEntries: vi.fn(async (_scope: string): Promise<{ k: string; updatedAt: number }[]> => []),
    countEntries: vi.fn(async (_scope: string): Promise<number> => 0),
    listOldestKeys: vi.fn(
      async (_scope: string, _limit: number): Promise<{ k: string; updatedAt: number }[]> => []
    ),
    listBlankStringCandidates: vi.fn(
      async (
        _scope: string,
        _after: { k: string; updatedAt: number } | null,
        _limit: number
      ): Promise<{ k: string; v: string; updatedAt: number }[]> => []
    ),
  },
}));

vi.mock('@/lib/persist/encrypted-kv', () => kvMock);

vi.mock('@sentry/react-native', () => ({
  captureException: vi.fn(),
}));

vi.mock('react-native', () => ({
  Alert: { alert },
  Platform: { OS: 'ios' },
  TextInput: 'TextInput',
  View: 'View',
}));

vi.mock('expo-crypto', () => ({ randomUUID: () => 'not-used' }));
vi.mock('expo-router', () => ({ router: { push: vi.fn() } }));
vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: 'Light' },
  NotificationFeedbackType: { Success: 'Success' },
}));

vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/pr-review/pr-review-reconnect-notice', () => ({
  PrReviewReconnectNotice: 'PrReviewReconnectNotice',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#000000' }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  connectionRefusesWrites: () => connectivity.value === 'offline',
  getCommittedConnectivityStatus: () => connectivity.value,
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => currentUser,
}));
vi.mock('@/lib/persist/use-draft-flush', () => ({ useDraftFlushOnBackground: vi.fn() }));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    moderation: {
      getTermsStatus: { query: () => gate.status() },
      acceptTerms: { mutate: () => termsStatus.accept() },
    },
  },
}));

const GITLAB_REF = { platform: 'gitlab' as const, projectPath: 'octocat/hello', mrIid: 1 };

const baseProps = {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  commentId: 7,
};

function makeReply(mutateAsync: (input: unknown) => Promise<unknown>): ReplyMutation {
  return { mutateAsync } as unknown as ReplyMutation;
}

const readyReply = makeReply(vi.fn(async () => ({})));

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  kvStore.clear();
  nextUpdatedAt = 1;
  currentUser.userId = 'u1';
  currentUser.isLoading = false;
  connectivity.value = 'online';
  gate.status.mockReset();
  gate.status.mockResolvedValue({ accepted: true, currentVersion: 'v1' });
  termsStatus.accept.mockReset();
  clearUgcTermsAcceptanceCache();
  resetDraftTimersForTests();
  resetReplyDraftCacheForTests();

  kvMock.getItem.mockImplementation(
    async (scope, k) => kvStore.get(storageKey(scope, k))?.v ?? null
  );
  kvMock.getItems.mockImplementation(async (scope, keys) => {
    const found = new Map<string, string>();
    for (const k of keys) {
      const entry = kvStore.get(storageKey(scope, k));
      if (entry) {
        found.set(k, entry.v);
      }
    }
    return found;
  });
  kvMock.setItem.mockImplementation(async (scope, k, v) => {
    kvStore.set(storageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
    nextUpdatedAt += 1;
  });
  kvMock.removeItem.mockImplementation(async (scope, k) => {
    kvStore.delete(storageKey(scope, k));
  });
  kvMock.removeItems.mockImplementation(async (scope, keys) => {
    for (const key of keys) {
      kvStore.delete(storageKey(scope, key));
    }
  });
  kvMock.countEntries.mockImplementation(
    async scope => [...kvStore.values()].filter(entry => entry.scope === scope).length
  );
});

afterEach(() => {
  unmountAll();
  resetDraftTimersForTests();
  resetReplyDraftCacheForTests();
});

describe('ReplyInput draft batching', () => {
  it('loads expanded replies in one batch and reuses cached drafts on warm remount', async () => {
    const commentIds = [7, 8, 9];
    for (const commentId of commentIds) {
      seedStoredValue(
        'draft:u1',
        prReplyDraftKey('octocat', 'hello', 1, commentId),
        JSON.stringify(`draft-${commentId}`)
      );
    }

    const first = await mount(
      createElement(
        'View',
        null,
        ...commentIds.map(commentId =>
          createElement(ReplyInput, { ...baseProps, commentId, reply: readyReply })
        )
      )
    );
    await flushAsync();

    const fields = first.root.findAllByType('TextInput');
    expect(fields.map(node => node.props.defaultValue)).toEqual(['draft-7', 'draft-8', 'draft-9']);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    expect(kvMock.getItems).toHaveBeenCalledWith(
      'draft:u1',
      commentIds.map(commentId => prReplyDraftKey('octocat', 'hello', 1, commentId))
    );
    expect(kvMock.getItem).not.toHaveBeenCalled();

    unmountAll();
    const warm = await mount(
      createElement(
        'View',
        null,
        ...commentIds.map(commentId =>
          createElement(ReplyInput, { ...baseProps, commentId, reply: readyReply })
        )
      )
    );
    await flushAsync();

    expect(warm.root.findAllByType('TextInput').map(node => node.props.defaultValue)).toEqual([
      'draft-7',
      'draft-8',
      'draft-9',
    ]);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    expect(kvMock.getItem).not.toHaveBeenCalled();
  });

  it('keeps provider and account scopes separate', async () => {
    const githubKey = prReplyDraftKey('octocat', 'hello', 1, baseProps.commentId);
    const gitlabKey = `${githubKey}@${providerPrRefKey(GITLAB_REF)}@org:null`;
    seedStoredValue('draft:u1', githubKey, JSON.stringify('github-draft'));
    seedStoredValue('draft:u1', gitlabKey, JSON.stringify('gitlab-draft'));
    seedStoredValue('draft:u2', githubKey, JSON.stringify('other-account-draft'));

    const providerRenderer = await mount(
      createElement(
        'View',
        null,
        createElement(ReplyInput, { ...baseProps, reply: readyReply }),
        createElement(ReplyInput, {
          ...baseProps,
          reply: readyReply,
          provider: { ref: GITLAB_REF, threadId: 'D-77', commentNodeId: '9001' },
        })
      )
    );
    await flushAsync();

    expect(
      providerRenderer.root.findAllByType('TextInput').map(node => node.props.defaultValue)
    ).toEqual(['github-draft', 'gitlab-draft']);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    expect(kvMock.getItems).toHaveBeenCalledWith('draft:u1', [githubKey, gitlabKey]);

    unmountAll();
    currentUser.userId = 'u2';
    const otherAccount = await mount(
      createElement(ReplyInput, { ...baseProps, reply: readyReply })
    );
    await flushAsync();

    expect(field(otherAccount).props.defaultValue).toBe('other-account-draft');
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
    expect(kvMock.getItems).toHaveBeenLastCalledWith('draft:u2', [githubKey]);
  });

  it('reloads the draft after the signed-in identity changes while mounted', async () => {
    const key = prReplyDraftKey('octocat', 'hello', 1, baseProps.commentId);
    seedStoredValue('draft:u1', key, JSON.stringify('first-account'));
    seedStoredValue('draft:u2', key, JSON.stringify('second-account'));

    const renderer = await mount(createElement(ReplyInput, { ...baseProps, reply: readyReply }));
    await flushAsync();
    expect(field(renderer).props.defaultValue).toBe('first-account');

    currentUser.userId = 'u2';
    act(() => {
      renderer.update(createElement(ReplyInput, { ...baseProps, reply: readyReply }));
    });
    await flushAsync();

    expect(field(renderer).props.defaultValue).toBe('second-account');
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
    expect(kvMock.getItems).toHaveBeenLastCalledWith('draft:u2', [key]);
  });

  it('isolates unhinted GitLab reply drafts across organization scopes', async () => {
    const githubKey = prReplyDraftKey('octocat', 'hello', 1, baseProps.commentId);
    const baseKey = `${githubKey}@${providerPrRefKey(GITLAB_REF)}`;
    const personalKey = `${baseKey}@org:null`;
    const orgAKey = `${baseKey}@org:${JSON.stringify('org-a')}`;
    const orgBKey = `${baseKey}@org:${JSON.stringify('org-b')}`;
    seedStoredValue('draft:u1', baseKey, JSON.stringify('legacy-unscoped-draft'));
    seedStoredValue('draft:u1', personalKey, JSON.stringify('personal-draft'));
    seedStoredValue('draft:u1', orgAKey, JSON.stringify('org-a-draft'));
    seedStoredValue('draft:u1', orgBKey, JSON.stringify('org-b-draft'));

    const provider = { ref: GITLAB_REF, threadId: 'D-77', commentNodeId: '9001' };
    const renderForScope = (organizationId: string | null) => (
      <ProviderPrScopeProvider value={{ ref: GITLAB_REF, organizationId }}>
        {createElement(ReplyInput, { ...baseProps, reply: readyReply, provider })}
      </ProviderPrScopeProvider>
    );

    const renderer = await mount(renderForScope(null));
    await flushAsync();
    expect(field(renderer).props.defaultValue).toBe('personal-draft');

    act(() => {
      renderer.update(renderForScope('org-a'));
    });
    await flushAsync();
    expect(field(renderer).props.defaultValue).toBe('org-a-draft');

    act(() => {
      renderer.update(renderForScope('org-b'));
    });
    await flushAsync();
    expect(field(renderer).props.defaultValue).toBe('org-b-draft');
    expect(kvMock.getItems).toHaveBeenLastCalledWith('draft:u1', [orgBKey]);
  });

  it('does not reuse a pre-upgrade unscoped provider draft in personal scope', async () => {
    const githubKey = prReplyDraftKey('octocat', 'hello', 1, baseProps.commentId);
    const baseKey = `${githubKey}@${providerPrRefKey(GITLAB_REF)}`;
    seedStoredValue('draft:u1', baseKey, JSON.stringify('legacy-unscoped-draft'));

    const renderer = await mount(
      <ProviderPrScopeProvider value={{ ref: GITLAB_REF, organizationId: null }}>
        {createElement(ReplyInput, {
          ...baseProps,
          reply: readyReply,
          provider: { ref: GITLAB_REF, threadId: 'D-77', commentNodeId: '9001' },
        })}
      </ProviderPrScopeProvider>
    );
    await flushAsync();

    expect(field(renderer).props.defaultValue).toBe('');
    expect(kvMock.getItems).toHaveBeenCalledWith('draft:u1', [`${baseKey}@org:null`]);
  });

  it('waits for a pending draft write before reading on remount', async () => {
    const key = prReplyDraftKey('octocat', 'hello', 1, baseProps.commentId);
    seedStoredValue('draft:u1', key, JSON.stringify('before-edit'));

    const first = await mount(createElement(ReplyInput, { ...baseProps, reply: readyReply }));
    await flushAsync();
    expect(field(first).props.defaultValue).toBe('before-edit');

    typeBody(first, 'after-edit');
    unmountAll();

    const remounted = await mount(createElement(ReplyInput, { ...baseProps, reply: readyReply }));
    await flushAsync();

    expect(field(remounted).props.defaultValue).toBe('after-edit');
    expect(kvMock.setItem).toHaveBeenCalledWith('draft:u1', key, JSON.stringify('after-edit'), {
      hasVisibleText: true,
    });
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
  });
});
