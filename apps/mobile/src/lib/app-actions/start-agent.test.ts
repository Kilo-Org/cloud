/* eslint-disable require-await, @typescript-eslint/require-await -- the fake mutate/fetch factories settle without await because they resolve immediately */
/* eslint-disable max-lines -- one mock harness covers the happy path, the retry semantics, the four failure codes and the continue variant */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getAgentSessionPath } from '@/components/agents/session-detail-routes';
import { i18n } from '@/i18n';
import { type OutboxRow } from '@/lib/persist/mutation-outbox';
import {
  _resetMutationOutboxStoresForTests,
  getMutationOutboxStore,
} from '@/lib/persist/mutation-outbox-store';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';
import { AGENT_MODEL_PREFERENCE_KEY } from '@/lib/storage-keys';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { resolveStartAgentRepository, startAgent } from './start-agent';

const SESSION_ID = 'ses_12345678901234567890123456';

const prepareSessionMutate = vi.hoisted(() => vi.fn());
const listOutboxRows = vi.hoisted(() => vi.fn());
const writeOutboxRow = vi.hoisted(() => vi.fn());
const removeOutboxRow = vi.hoisted(() => vi.fn());
const recentRepositoriesQuery = vi.hoisted(() => vi.fn());
const getMeQuery = vi.hoisted(() => vi.fn());
const getModelPreferencesQuery = vi.hoisted(() => vi.fn());
const getItemAsync = vi.hoisted(() => vi.fn());
const setItemAsync = vi.hoisted(() => vi.fn());
const deleteItemAsync = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());
const cryptoMock = vi.hoisted(() => ({ next: 0 }));

vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  E2E_SECURE_STORE_FAULT_MS: 0,
  WEB_BASE_URL: 'https://api.example.com',
}));

vi.mock('expo-secure-store', () => ({ getItemAsync, setItemAsync, deleteItemAsync }));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: vi.fn() },
}));

// One deterministic UUID per intent, so a retained key and a rotated key are
// distinct values the assertions can name without reaching into the module.
vi.mock('expo-crypto', () => ({
  randomUUID: () => {
    cryptoMock.next += 1;
    return `op-key-${cryptoMock.next}`;
  },
}));

// The personal catalogue is a gateway read through the UTS grant; the fake names the origin the
// suite's fetch stub answers and leaves the grant out of a headless test.
vi.mock('@/lib/auth/uts-gateway', () => ({
  fetchPersonalGatewayModels: () => fetch('https://api.example.com/api/v1/models'),
}));

// The outbox is a native SQLCipher chain; the fake below mirrors the two reads
// and the write/remove the headless runtime uses (the real module's semantics
// are covered by its own suite).
vi.mock('@/lib/persist/mutation-outbox', () => ({
  listOutboxRows,
  writeOutboxRow,
  removeOutboxRow,
}));

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: { prepareSession: { mutate: prepareSessionMutate } },
    organizations: { cloudAgentNext: { prepareSession: { mutate: prepareSessionMutate } } },
    cliSessionsV2: { recentRepositories: { query: recentRepositoriesQuery } },
    user: { getMe: { query: getMeQuery } },
    modelPreferences: { get: { query: getModelPreferencesQuery } },
  },
  useTRPC: () => ({}),
}));

// Mirror of the real retryability predicate (covered by its own suite); this
// test only needs one retryable and one terminal shape.
vi.mock('@/components/agents/mobile-session-manager', () => {
  const TRANSIENT_CODES = new Set([
    'INTERNAL_SERVER_ERROR',
    'BAD_GATEWAY',
    'SERVICE_UNAVAILABLE',
    'GATEWAY_TIMEOUT',
    'TIMEOUT',
    'TOO_MANY_REQUESTS',
  ]);
  return {
    isCloudPrepareRetryableError: (error: unknown) => {
      const record = error as { data?: { code?: string }; code?: string; message?: string };
      const code = record.data?.code ?? record.code;
      if (code === undefined) {
        return true;
      }
      if (code === 'CONFLICT') {
        return record.message === 'creation_in_progress';
      }
      return TRANSIENT_CODES.has(code);
    },
  };
});

// One catalogue row the real `toModelOptions` turns into a variant bearing
// option, so the auto-selection picks the same model/variant the form would.
const CATALOG_MODEL = {
  id: 'anthropic/claude',
  name: 'Claude: Sonnet',
  opencode: { variants: { low: {}, high: {} } },
};

function serviceUnavailableError(): Error {
  return Object.assign(new Error('service_unavailable'), {
    data: { code: 'SERVICE_UNAVAILABLE' },
  });
}

function badRequestError(): Error {
  return Object.assign(new Error('session_creation_failed'), { data: { code: 'BAD_REQUEST' } });
}

/**
 * A rejection that starts sign-out while the prepare handles it and clears it
 * again before the action resumes, mirroring a sign-out that clears without an
 * epoch change. The prepare observes sign-out active and aborts; the action's
 * own post-prepare check then observes it cleared.
 */
function signOutClearingRejection(error: Error): Promise<never> {
  setSignOutActive(true);
  return new Promise((_resolve, reject) => {
    queueMicrotask(() => {
      reject(error);
      // Queue the clear after the prepare's rejection handler has observed
      // sign-out active.
      queueMicrotask(() => {
        setSignOutActive(false);
      });
    });
  });
}

/** The organization subscription gate's rejection of a create. */
function trialRefusalError(): Error {
  return Object.assign(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE), {
    data: { code: 'FORBIDDEN' },
  });
}

function usedOperationKeys(): (string | undefined)[] {
  return prepareSessionMutate.mock.calls.map(
    call => (call[0] as { operationKey?: string }).operationKey
  );
}

function writtenRow(index = 0): OutboxRow {
  return writeOutboxRow.mock.calls[index]?.[1] as OutboxRow;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolveFn: ((value: T) => void) | undefined = undefined;
  const promise = new Promise<T>(resolve => {
    resolveFn = resolve;
  });
  return {
    promise,
    resolve: (value: T) => {
      resolveFn?.(value);
    },
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  _resetMutationOutboxStoresForTests();
  setSignOutActive(false);
  const { beginAuthenticatedOwner } = await import('@/lib/context-scope');
  beginAuthenticatedOwner();
  cryptoMock.next = 0;
  prepareSessionMutate.mockResolvedValue({ kiloSessionId: SESSION_ID });
  recentRepositoriesQuery.mockResolvedValue({ repositories: [] });
  getMeQuery.mockResolvedValue({ id: 'user-1' });
  getModelPreferencesQuery.mockResolvedValue({ favorites: [], lastSelected: null });
  getItemAsync.mockResolvedValue(null);
  setItemAsync.mockResolvedValue(undefined);
  deleteItemAsync.mockResolvedValue(undefined);
  listOutboxRows.mockResolvedValue([]);
  writeOutboxRow.mockImplementation(async (_userId: string, row: OutboxRow) => row.operationKey);
  removeOutboxRow.mockResolvedValue(true);
  fetchMock.mockResolvedValue({
    ok: true,
    json: async (): Promise<{ data: (typeof CATALOG_MODEL)[] }> => ({ data: [CATALOG_MODEL] }),
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('__DEV__', false);
  const runtime = await import('@/lib/app-actions/start-agent-runtime');
  runtime._resetModelCatalogCacheForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveStartAgentRepository', () => {
  it('resolves a recent repository', async () => {
    recentRepositoriesQuery.mockResolvedValue({
      repositories: [{ gitUrl: 'https://github.com/owner/recent.git' }],
    });

    await expect(resolveStartAgentRepository({ prompt: 'inspect the project' })).resolves.toEqual({
      ok: true,
      repository: { platform: 'github', fullName: 'owner/recent', isPrivate: false },
    });
  });

  it('resolves a nested GitLab project', async () => {
    await expect(
      resolveStartAgentRepository({
        prompt: 'inspect the project',
        repository: 'https://gitlab.com/group/sub/project',
      })
    ).resolves.toEqual({
      ok: true,
      repository: { platform: 'gitlab', fullName: 'group/sub/project', isPrivate: false },
    });
    expect(recentRepositoriesQuery).not.toHaveBeenCalled();
  });
});
describe('startAgent happy path', () => {
  it('starts a session and returns its id and the agent-chat href', async () => {
    const result = await startAgent({
      prompt: 'fix the failing build',
      repository: 'https://github.com/owner/repo',
    });

    if (!result.ok) {
      throw new Error(`expected a successful start, got ${result.code}`);
    }
    expect(result.action).toBe('StartAgent');
    expect(result.sessionId).toBe(SESSION_ID);
    expect(result.href).toBe(getAgentSessionPath(SESSION_ID));
    expect(result.message).toBe(i18n.t('common.done'));
  });

  it('prepares with the same body the in-app form sends', async () => {
    await startAgent({
      prompt: 'fix the failing build',
      repository: 'https://github.com/owner/repo',
    });

    expect(prepareSessionMutate).toHaveBeenCalledTimes(1);
    expect(prepareSessionMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: 'fix the failing build',
        mode: 'code',
        model: 'anthropic/claude',
        variant: 'low',
        githubRepo: 'owner/repo',
        autoCommit: false,
        autoInitiate: true,
        operationKey: expect.any(String),
      })
    );
  });

  it('prepares with a resolved GitLab project', async () => {
    await startAgent({
      prompt: 'inspect the project',
      resolvedRepository: {
        platform: 'gitlab',
        fullName: 'group/sub/project',
        isPrivate: true,
      },
    });

    expect(prepareSessionMutate).toHaveBeenCalledWith(
      expect.objectContaining({ gitlabProject: 'group/sub/project', autoInitiate: true })
    );
    expect(recentRepositoriesQuery).not.toHaveBeenCalled();
  });

  it('persists the safe-retry row before the mutate and removes it on success', async () => {
    await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(writeOutboxRow).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        taxonomy: 'safe-retry',
        operationKey: expect.any(String),
        fingerprint: expect.any(String),
      })
    );
    expect(writeOutboxRow.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      prepareSessionMutate.mock.invocationCallOrder[0] ?? 0
    );
    expect(removeOutboxRow).toHaveBeenCalledTimes(1);
    expect(removeOutboxRow).toHaveBeenCalledWith('user-1', writtenRow().fingerprint);
  });

  it('uses the most recent repository when the request names none', async () => {
    recentRepositoriesQuery.mockResolvedValue({
      repositories: [{ gitUrl: 'git@github.com:owner/recent.git', lastUsedAt: '2026-09-15' }],
    });

    const result = await startAgent({ prompt: 'fix the failing build' });

    expect(result.ok).toBe(true);
    expect(prepareSessionMutate).toHaveBeenCalledWith(
      expect.objectContaining({ githubRepo: 'owner/recent' })
    );
  });

  it('starts the user lookup while the model catalogue fetch is still pending', async () => {
    let resolveFetch: (value: unknown) => void = () => undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveFetch = resolve;
        })
    );

    const pending = startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });
    try {
      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalled();
      });
      expect(getMeQuery).toHaveBeenCalledTimes(1);
    } finally {
      resolveFetch({ ok: true, json: async () => ({ data: [CATALOG_MODEL] }) });
    }

    await expect(pending).resolves.toMatchObject({ ok: true });
  });

  it('skips the model catalogue while looking up the user for an explicit model', async () => {
    let resolveMe: (value: { id: string }) => void = () => undefined;
    getMeQuery.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveMe = resolve;
        })
    );

    const pending = startAgent({
      prompt: 'fix the failing build',
      repository: 'owner/repo',
      model: 'anthropic/claude',
      variant: 'high',
    });
    try {
      await vi.waitFor(() => {
        expect(getMeQuery).toHaveBeenCalledTimes(1);
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      resolveMe({ id: 'user-1' });
    }

    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(prepareSessionMutate).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'anthropic/claude', variant: 'high' })
    );
  });

  it('reuses the confirmed user id across starts in the same auth epoch', async () => {
    await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });
    await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(getMeQuery).toHaveBeenCalledTimes(1);
  });

  it('does not cache a rejected or empty identity lookup', async () => {
    getMeQuery.mockRejectedValueOnce(new Error('user lookup failed'));
    await expect(
      startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' })
    ).resolves.toMatchObject({ ok: false, code: 'start-failed', retryable: true });

    getMeQuery.mockResolvedValueOnce({ id: null });
    await expect(
      startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' })
    ).resolves.toMatchObject({ ok: false, code: 'start-failed', retryable: true });

    await expect(
      startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' })
    ).resolves.toMatchObject({ ok: true });
    expect(getMeQuery).toHaveBeenCalledTimes(3);
  });
});

describe('startAgent model catalog cache', () => {
  it('reuses the parsed catalog while fresh and refetches after its TTL', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const runtime = await import('@/lib/app-actions/start-agent-runtime');
      await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
      await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      now += 5 * 60 * 1000 + 1;
      await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not cache a rejected or non-ok catalog read', async () => {
    const runtime = await import('@/lib/app-actions/start-agent-runtime');
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });
    await expect(runtime.modelCatalog()).resolves.toBeNull();

    fetchMock.mockRejectedValueOnce(new Error('network_down'));
    await expect(runtime.modelCatalog()).resolves.toBeNull();

    await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('drops catalog entries when the auth epoch changes', async () => {
    const runtime = await import('@/lib/app-actions/start-agent-runtime');
    await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    bumpAuthEpoch();
    await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache an in-flight catalog fetched under a previous auth epoch', async () => {
    const runtime = await import('@/lib/app-actions/start-agent-runtime');
    let resolveFetch: (value: unknown) => void = () => undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveFetch = resolve;
        })
    );

    const pending = runtime.modelCatalog();
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    bumpAuthEpoch();
    resolveFetch({ ok: true, json: async () => ({ data: [CATALOG_MODEL] }) });

    await expect(pending).resolves.toHaveLength(1);
    await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keys entries by the active language', async () => {
    const runtime = await import('@/lib/app-actions/start-agent-runtime');
    const previous = i18n.language;
    try {
      await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
      i18n.language = 'es';
      await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      i18n.language = previous;
      await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      i18n.language = previous;
    }
  });

  it('evicts the oldest language entry when the cache reaches its bound', async () => {
    const runtime = await import('@/lib/app-actions/start-agent-runtime');
    const previous = i18n.language;
    try {
      const languages = Array.from({ length: 9 }, (_, index) => `bench-language-${index}`);
      const loadLanguage = async (index: number): Promise<void> => {
        const language = languages.at(index);
        if (language === undefined) {
          return;
        }
        i18n.language = language;
        await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
        await loadLanguage(index + 1);
      };
      await loadLanguage(0);
      expect(fetchMock).toHaveBeenCalledTimes(9);

      i18n.language = 'bench-language-0';
      await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(10);

      i18n.language = 'bench-language-8';
      await expect(runtime.modelCatalog()).resolves.toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(10);
    } finally {
      i18n.language = previous;
    }
  });
});

describe('startAgent canonical outbox store', () => {
  it('shares the headless outbox with the canonical per-user store', async () => {
    const runtime = await import('@/lib/app-actions/start-agent-runtime');
    const outbox = runtime.createOutbox('user-1');
    try {
      await expect(outbox.whenLoaded()).resolves.toBe(true);

      const key = await outbox.writeSafeRetry({
        operationKey: 'headless-key',
        fingerprint: 'fp-shared',
        input: { prompt: 'hello' },
      });

      expect(key).toBe('headless-key');
      expect(getMutationOutboxStore('user-1').getStoredOperationKey('fp-shared')).toBe(
        'headless-key'
      );
    } finally {
      outbox.dispose();
    }
  });

  it('keeps the headless outbox alive while a mounted hook retires', async () => {
    const load = deferred<OutboxRow[] | null>();
    listOutboxRows.mockImplementationOnce(async () => load.promise);
    const runtime = await import('@/lib/app-actions/start-agent-runtime');
    const outbox = runtime.createOutbox('user-1');
    try {
      const pending = outbox.whenLoaded();
      const store = getMutationOutboxStore('user-1');
      const stop = store.subscribe(() => undefined);
      stop();

      expect(store.isRetired()).toBe(false);

      load.resolve([
        {
          taxonomy: 'safe-retry',
          operationKey: 'stored-key',
          fingerprint: 'fp-1',
          input: { prompt: 'hello' },
        },
      ]);
      await expect(pending).resolves.toBe(true);
      expect(outbox.getStoredOperationKey('fp-1')).toBe('stored-key');

      const revive = store.subscribe(() => undefined);
      expect(outbox.getStoredOperationKey('fp-1')).toBe('stored-key');
      revive();
    } finally {
      outbox.dispose();
    }
    expect(getMutationOutboxStore('user-1').isRetired()).toBe(true);
  });

  it('releases its lifecycle pin when a start intent settles', async () => {
    prepareSessionMutate.mockResolvedValueOnce({ kiloSessionId: SESSION_ID });
    await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });
    expect(getMutationOutboxStore('user-1').isRetired()).toBe(true);
  });
});

describe('startAgent retry semantics', () => {
  it('keeps the persisted safe-retry key and the row when the backend is retryable', async () => {
    prepareSessionMutate.mockRejectedValueOnce(serviceUnavailableError());

    const first = await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(first).toMatchObject({ ok: false, code: 'start-failed', retryable: true });
    expect(removeOutboxRow).not.toHaveBeenCalled();
    const persistedRow = writtenRow();

    // A relaunch: the in-process key holder is gone, so only the persisted
    // row can carry the key into the retry.
    const runtime = await import('@/lib/app-actions/start-agent-runtime');
    runtime.rotateKey();
    listOutboxRows.mockResolvedValue([persistedRow]);
    prepareSessionMutate.mockResolvedValueOnce({ kiloSessionId: SESSION_ID });

    const second = await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(second.ok).toBe(true);
    const keys = usedOperationKeys();
    expect(keys[1]).toBe(persistedRow.operationKey);
    expect(keys[1]).toBe(keys[0]);
    expect(writtenRow(1).operationKey).toBe(persistedRow.operationKey);
  });

  it('rotates the key and drops the row on a terminal rejection', async () => {
    prepareSessionMutate.mockRejectedValueOnce(badRequestError());

    const first = await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(first).toMatchObject({ ok: false, code: 'start-failed', retryable: false });
    expect(removeOutboxRow).toHaveBeenCalledTimes(1);
    expect(removeOutboxRow).toHaveBeenCalledWith('user-1', writtenRow().fingerprint);

    prepareSessionMutate.mockResolvedValueOnce({ kiloSessionId: SESSION_ID });
    await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    const keys = usedOperationKeys();
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('rotates the in-process key when the intent fingerprint changes', async () => {
    const runtime = await import('@/lib/app-actions/start-agent-runtime');
    runtime.rotateKey();
    prepareSessionMutate.mockRejectedValue(serviceUnavailableError());

    await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });
    await startAgent({ prompt: 'fix the failing test', repository: 'owner/repo' });
    await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    const keys = usedOperationKeys();
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[1]);
  });

  it('refuses the intent when the stored rows could not be read', async () => {
    listOutboxRows.mockResolvedValue(null);

    const result = await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(result).toMatchObject({ ok: false, code: 'start-failed', retryable: true });
    expect(prepareSessionMutate).not.toHaveBeenCalled();
    expect(writeOutboxRow).not.toHaveBeenCalled();
  });
});

describe('startAgent failure codes', () => {
  it('reports an empty prompt when neither a prompt nor a session is present', async () => {
    const result = await startAgent({ prompt: '   ' });

    expect(result).toMatchObject({
      ok: false,
      action: 'StartAgent',
      code: 'empty-prompt',
      retryable: false,
      message: i18n.t('appActions.start.promptRequired'),
    });
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('reports no-repository when nothing was used recently', async () => {
    recentRepositoriesQuery.mockResolvedValue({ repositories: [] });

    const result = await startAgent({ prompt: 'fix the failing build' });

    expect(result).toMatchObject({
      ok: false,
      code: 'no-repository',
      retryable: false,
    });
    // No provider is known on this path, so the message must not point the
    // user at one provider's app or installation.
    const message = i18n.t('appActions.start.repositoryRequired');
    if (result.ok) {
      throw new Error('expected a no-repository failure');
    }
    expect(result.message).toBe(message);
    expect(message).not.toMatch(/GitHub|GitLab|Bitbucket/);
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('reports unsupported-repository for a Bitbucket repository', async () => {
    const result = await startAgent({
      prompt: 'fix the failing build',
      repository: 'https://bitbucket.org/workspace/repo',
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'unsupported-repository',
      retryable: false,
      message: i18n.t('appActions.start.repositoryUnsupported', { repository: 'workspace/repo' }),
    });
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('reports unsupported-repository when only a Bitbucket repository was used recently', async () => {
    recentRepositoriesQuery.mockResolvedValue({
      repositories: [{ gitUrl: 'git@bitbucket.org:workspace/repo.git', lastUsedAt: '2026-09-15' }],
    });

    const result = await startAgent({ prompt: 'fix the failing build' });

    expect(result).toMatchObject({
      ok: false,
      code: 'unsupported-repository',
      retryable: false,
      message: i18n.t('appActions.start.repositoryUnsupported', { repository: 'workspace/repo' }),
    });
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('reports unknown-repository for a host that is not a known provider', async () => {
    const result = await startAgent({
      prompt: 'fix the failing build',
      repository: 'https://git.example.com/owner/repo',
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'unknown-repository',
      retryable: false,
      message: i18n.t('appActions.start.repositoryUnknown', {
        repository: 'https://git.example.com/owner/repo',
      }),
    });
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('reports a retryable start-failed for a transient backend failure', async () => {
    prepareSessionMutate.mockRejectedValueOnce(serviceUnavailableError());

    const result = await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(result).toMatchObject({
      ok: false,
      code: 'start-failed',
      retryable: true,
      message: i18n.t('agentChat.session.serviceUnavailable'),
    });
  });

  it('reports a non-retryable start-failed when the model catalogue is unusable', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500 });

    const result = await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(result).toMatchObject({
      ok: false,
      code: 'start-failed',
      retryable: false,
      message: i18n.t('agentChat.newSession.failedToCreate'),
    });
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('prefers the terminal model failure when the user lookup also rejects', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500 });
    getMeQuery.mockRejectedValueOnce(new Error('user lookup failed'));

    const result = await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(result).toMatchObject({
      ok: false,
      code: 'start-failed',
      retryable: false,
      message: i18n.t('agentChat.newSession.failedToCreate'),
    });
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('reports a retryable start-failed when the user lookup rejects', async () => {
    getMeQuery.mockRejectedValueOnce(new Error('user lookup failed'));

    const result = await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(result).toMatchObject({ ok: false, code: 'start-failed', retryable: true });
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('reports a retryable start-failed when the user lookup returns no user', async () => {
    getMeQuery.mockResolvedValueOnce({ id: null });

    const result = await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(result).toMatchObject({ ok: false, code: 'start-failed', retryable: true });
    expect(prepareSessionMutate).not.toHaveBeenCalled();

    await expect(
      startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' })
    ).resolves.toMatchObject({ ok: true });
    expect(getMeQuery).toHaveBeenCalledTimes(2);
  });

  it('reports the trial refusal in its reader copy with the flag the caller adds the step from', async () => {
    prepareSessionMutate.mockRejectedValueOnce(trialRefusalError());

    const billingRole = await startAgent({
      prompt: 'fix the failing build',
      repository: 'owner/repo',
      canManageBilling: true,
    });

    expect(billingRole).toMatchObject({
      ok: false,
      code: 'start-failed',
      retryable: false,
      trialRefusal: true,
      message: i18n.t('common.organizationTrialEndedBilling'),
    });

    prepareSessionMutate.mockRejectedValueOnce(trialRefusalError());

    const otherRole = await startAgent({
      prompt: 'fix the failing build',
      repository: 'owner/repo',
    });

    expect(otherRole).toMatchObject({
      ok: false,
      trialRefusal: true,
      message: i18n.t('common.organizationTrialEnded'),
    });
  });
});

describe('startAgent continue variant', () => {
  it('sends the clone body: cloneFromKiloSessionId, autoInitiate, operationKey, no prompt', async () => {
    const result = await startAgent({
      prompt: '',
      sessionId: SESSION_ID,
      repository: 'owner/repo',
    });

    expect(result).toMatchObject({ ok: true, sessionId: SESSION_ID });
    const body = prepareSessionMutate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body).toMatchObject({
      mode: 'code',
      model: 'anthropic/claude',
      variant: 'low',
      githubRepo: 'owner/repo',
      autoCommit: false,
      autoInitiate: true,
      cloneFromKiloSessionId: SESSION_ID,
      operationKey: expect.any(String),
    });
    expect(body).not.toHaveProperty('prompt');
    expect(body).not.toHaveProperty('initialMessageId');
    // The clone schema carries exactly these fields — nothing else leaks in.
    expect(new Set(Object.keys(body))).toEqual(
      new Set([
        'autoCommit',
        'autoInitiate',
        'cloneFromKiloSessionId',
        'githubRepo',
        'mode',
        'model',
        'operationKey',
        'variant',
      ])
    );
  });

  it('continues even when the prompt is blank and a session is named', async () => {
    const result = await startAgent({
      prompt: '   ',
      sessionId: SESSION_ID,
      repository: 'owner/repo',
    });

    expect(result.ok).toBe(true);
    expect(prepareSessionMutate).toHaveBeenCalledTimes(1);
  });
});

describe('startAgent auth fencing', () => {
  it('returns start-cancelled without creating when the auth epoch changes while resolving the user', async () => {
    getMeQuery.mockImplementationOnce(async () => {
      bumpAuthEpoch();
      return { id: 'user-1' };
    });

    await expect(
      startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' })
    ).resolves.toMatchObject({
      ok: false,
      action: 'StartAgent',
      code: 'start-cancelled',
      retryable: false,
    });
    expect(prepareSessionMutate).not.toHaveBeenCalled();
    expect(writeOutboxRow).not.toHaveBeenCalled();
  });

  it('returns start-cancelled without creating when sign-out starts while resolving the repository', async () => {
    recentRepositoriesQuery.mockImplementationOnce(async () => {
      setSignOutActive(true);
      return { repositories: [{ gitUrl: 'https://github.com/owner/recent.git' }] };
    });

    await expect(startAgent({ prompt: 'fix the failing build' })).resolves.toMatchObject({
      ok: false,
      code: 'start-cancelled',
    });
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('returns start-cancelled when a resolution rejects after the account changed', async () => {
    getMeQuery.mockImplementationOnce(async () => {
      bumpAuthEpoch();
      throw new Error('network_down');
    });

    await expect(
      startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' })
    ).resolves.toMatchObject({
      ok: false,
      code: 'start-cancelled',
      retryable: false,
    });
    expect(prepareSessionMutate).not.toHaveBeenCalled();
    expect(writeOutboxRow).not.toHaveBeenCalled();
  });

  it('maps an auth-aborted prepare to start-cancelled instead of a retryable failure', async () => {
    listOutboxRows.mockImplementationOnce(async () => {
      bumpAuthEpoch();
      return [];
    });

    await expect(
      startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' })
    ).resolves.toMatchObject({
      ok: false,
      code: 'start-cancelled',
      retryable: false,
    });
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('maps an aborted prepare to start-cancelled when sign-out clears before the action resumes', async () => {
    prepareSessionMutate.mockImplementationOnce(() => signOutClearingRejection(badRequestError()));

    await expect(
      startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' })
    ).resolves.toMatchObject({
      ok: false,
      action: 'StartAgent',
      code: 'start-cancelled',
      retryable: false,
    });
    expect(removeOutboxRow).not.toHaveBeenCalled();
  });

  it('mints a fresh operation key after the auth epoch changes', async () => {
    const runtime = await import('@/lib/app-actions/start-agent-runtime');
    runtime.rotateKey();
    prepareSessionMutate.mockRejectedValueOnce(serviceUnavailableError());

    await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });
    const firstKey = usedOperationKeys()[0];

    bumpAuthEpoch();
    prepareSessionMutate.mockResolvedValueOnce({ kiloSessionId: SESSION_ID });
    await startAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    const secondKey = usedOperationKeys()[1];
    expect(secondKey).toBeDefined();
    expect(secondKey).not.toBe(firstKey);
  });
});

describe('startAgent canonical model preference', () => {
  /** Fresh canonical store: the module reads disk at evaluation, so reset first. */
  function diskPreference(raw: string): void {
    getItemAsync.mockImplementation(async (key: string) =>
      key === AGENT_MODEL_PREFERENCE_KEY ? raw : null
    );
  }

  it('restores the persisted model preference through the canonical store', async () => {
    diskPreference(JSON.stringify({ personal: { model: 'anthropic/claude', variant: 'high' } }));
    vi.resetModules();
    const { startAgent: freshStartAgent } = await import('./start-agent');

    await freshStartAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(prepareSessionMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'anthropic/claude', variant: 'high' })
    );
    expect(getItemAsync.mock.calls[0]?.[0]).toBe(AGENT_MODEL_PREFERENCE_KEY);
  });

  it('uses the server canonical last-selected value over a stale local entry', async () => {
    diskPreference(JSON.stringify({ personal: { model: 'anthropic/claude', variant: 'low' } }));
    getModelPreferencesQuery.mockResolvedValue({
      favorites: [],
      lastSelected: { model: 'anthropic/claude', variant: 'high' },
    });
    vi.resetModules();
    const { startAgent: freshStartAgent } = await import('./start-agent');

    await freshStartAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(prepareSessionMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'anthropic/claude', variant: 'high' })
    );
    await vi.waitFor(() => {
      expect(setItemAsync).toHaveBeenCalledWith(
        AGENT_MODEL_PREFERENCE_KEY,
        JSON.stringify({ personal: { model: 'anthropic/claude', variant: 'high' } })
      );
    });
  });

  it('falls back to the local preference when the server read fails', async () => {
    diskPreference(JSON.stringify({ personal: { model: 'anthropic/claude', variant: 'high' } }));
    getModelPreferencesQuery.mockRejectedValueOnce(new Error('offline'));
    vi.resetModules();
    const { startAgent: freshStartAgent } = await import('./start-agent');

    await freshStartAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(prepareSessionMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'anthropic/claude', variant: 'high' })
    );
  });

  it('does not mirror a late server preference after the account changes', async () => {
    diskPreference(JSON.stringify({ personal: { model: 'anthropic/claude', variant: 'low' } }));
    vi.resetModules();
    const { bumpAuthEpoch: bumpFreshAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { startAgent: freshStartAgent } = await import('./start-agent');
    const { getStoredModelPreference } = await import('@/lib/hooks/use-persisted-agent-model');
    getModelPreferencesQuery.mockImplementationOnce(async () => {
      bumpFreshAuthEpoch();
      return { favorites: [], lastSelected: { model: 'anthropic/claude', variant: 'high' } };
    });

    await expect(
      freshStartAgent({ prompt: 'fix the failing build', repository: 'owner/repo' })
    ).resolves.toMatchObject({ ok: false, code: 'start-cancelled' });
    expect(getStoredModelPreference(undefined)).toEqual({
      model: 'anthropic/claude',
      variant: 'low',
    });
    expect(setItemAsync).not.toHaveBeenCalledWith(
      AGENT_MODEL_PREFERENCE_KEY,
      expect.stringContaining('high')
    );
  });

  it('uses a pending preference while disk still holds the old value', async () => {
    diskPreference(JSON.stringify({ personal: { model: 'anthropic/claude', variant: 'low' } }));
    vi.resetModules();
    const { setDefaultModelForContext } = await import('@/lib/hooks/use-persisted-agent-model');
    setDefaultModelForContext(undefined, { model: 'anthropic/claude', variant: 'high' });
    const { startAgent: freshStartAgent } = await import('./start-agent');

    await freshStartAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    expect(prepareSessionMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'anthropic/claude', variant: 'high' })
    );
  });

  it('ignores stale disk bytes after the canonical preference is cleared', async () => {
    diskPreference(JSON.stringify({ personal: { model: 'anthropic/claude', variant: 'high' } }));
    vi.resetModules();
    const { clearAgentModelPreference } = await import('@/lib/hooks/use-persisted-agent-model');
    clearAgentModelPreference();
    const { startAgent: freshStartAgent } = await import('./start-agent');

    await freshStartAgent({ prompt: 'fix the failing build', repository: 'owner/repo' });

    // Cleared preference falls back to the catalogue's auto-selected variant.
    expect(prepareSessionMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'anthropic/claude', variant: 'low' })
    );
  });
});
