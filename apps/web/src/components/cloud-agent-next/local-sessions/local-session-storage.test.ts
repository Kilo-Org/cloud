import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { LocalSession } from './local-session';
import {
  clearStoredLocalSessions,
  localSessionsStorageKey,
  readStoredLocalSessions,
  writeStoredLocalSessions,
} from './local-session-storage';

const STORAGE_KEY = 'local-session-storage-test';
const SYNCING_ID = 'ses_0123456789ab0123456789ABCD';
const FAILED_ID = 'ses_0123456789ab0123456789ABCE';
const SYNCED_ID = 'ses_0123456789ab0123456789ABCF';

const personalInput = {
  githubRepo: 'kilo/repo',
  prompt: 'Fix this',
  mode: 'code',
  model: 'provider/model',
  initialMessageId: 'message-1',
  attachments: { path: 'message-1', files: ['notes.txt'] },
};

const organizationInput = {
  ...personalInput,
  organizationId: '00000000-0000-4000-8000-000000000001',
};

const syncing: LocalSession = {
  kiloSessionId: SYNCING_ID,
  operationKey: '00000000-0000-4000-8000-000000000001',
  organizationId: null,
  worktreeId: 'worktree_1',
  request: { kind: 'worktree-chat', sourceKiloSessionId: 'ses_source_1' },
  repository: 'kilo/repo',
  branch: 'main',
  composer: {
    mode: 'code',
    model: 'provider/model',
    variant: 'high',
    runtimeAgents: [{ slug: 'reviewer', name: 'Reviewer', model: 'provider/pinned' }],
  },
  firstMessage: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  sync: { state: 'syncing' },
};

const failed: LocalSession = {
  kiloSessionId: FAILED_ID,
  operationKey: '00000000-0000-4000-8000-000000000002',
  organizationId: null,
  worktreeId: null,
  request: { kind: 'new-session', input: personalInput },
  repository: 'kilo/repo',
  branch: null,
  composer: null,
  firstMessage: { id: 'message-1', prompt: 'Fix this', attachmentNames: ['notes.txt'] },
  createdAt: '2026-12-01T11:00:00.000Z',
  sync: {
    state: 'failed',
    message: 'Insufficient credits.',
    reason: 'Add credits to continue.',
    retrySameAttempt: true,
    canReleaseUploads: false,
    billingFailure: {
      code: 'INSUFFICIENT_CREDITS',
      payer: { type: 'user', id: 'user_1' },
      retryable: false,
      remainingMicrodollars: 0,
    },
  },
};

const synced: LocalSession = {
  kiloSessionId: SYNCED_ID,
  operationKey: '00000000-0000-4000-8000-000000000003',
  organizationId: '00000000-0000-4000-8000-000000000001',
  worktreeId: null,
  request: { kind: 'new-organization-session', input: organizationInput },
  repository: 'kilo/repo',
  branch: 'feature',
  composer: null,
  firstMessage: null,
  createdAt: '2026-12-01T12:00:00.000Z',
  sync: { state: 'synced' },
};

describe('local session storage', () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const values = new Map<string, string>();

  beforeEach(() => {
    values.clear();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        sessionStorage: {
          get length() {
            return values.size;
          },
          key: (index: number) => Array.from(values.keys())[index] ?? null,
          getItem: (key: string) => values.get(key) ?? null,
          setItem: (key: string, value: string) => values.set(key, value),
          removeItem: (key: string) => values.delete(key),
        },
      },
    });
  });

  afterEach(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete (globalThis as { window?: unknown }).window;
  });

  it('clears every stored local session without touching unrelated keys', () => {
    values.set('cloud-agent:local-sessions:user_1:personal', '[]');
    values.set('cloud-agent:local-sessions:user_2:org_1', '[]');
    values.set('unrelated-key', 'keep');

    clearStoredLocalSessions();

    expect(Array.from(values.entries())).toEqual([['unrelated-key', 'keep']]);
  });

  it('scopes the storage key to the user and organization', () => {
    expect(localSessionsStorageKey('user_1', null)).toBe(
      'cloud-agent:local-sessions:user_1:personal'
    );
    expect(localSessionsStorageKey('user_1', 'org_1')).toBe(
      'cloud-agent:local-sessions:user_1:org_1'
    );
  });

  it('writes pending sessions and removes the key once only synced sessions remain', () => {
    writeStoredLocalSessions(STORAGE_KEY, [syncing, synced]);

    expect(readStoredLocalSessions(STORAGE_KEY)).toEqual([syncing]);

    writeStoredLocalSessions(STORAGE_KEY, [synced]);

    expect(values.has(STORAGE_KEY)).toBe(false);
    expect(readStoredLocalSessions(STORAGE_KEY)).toEqual([]);
  });

  it('round-trips every request kind, composer, first message, and sync state', () => {
    values.set(STORAGE_KEY, JSON.stringify([syncing, failed, synced]));

    expect(readStoredLocalSessions(STORAGE_KEY)).toEqual([syncing, failed, synced]);
  });

  it('keeps valid pending sessions when another stored entry is invalid', () => {
    const withRequestExtras = {
      ...syncing,
      request: { ...syncing.request, extraRequestField: 'keep' },
    };
    values.set(
      STORAGE_KEY,
      JSON.stringify([
        withRequestExtras,
        { ...syncing, kiloSessionId: 'not-a-session-id' },
        failed,
        {
          ...syncing,
          kiloSessionId: 'ses_0123456789ab0123456789ABCG',
          request: { kind: 'future-request-kind' },
        },
        {
          ...syncing,
          kiloSessionId: 'ses_0123456789ab0123456789ABCH',
          sync: { state: 'future-sync-state' },
        },
      ])
    );

    const restored = readStoredLocalSessions(STORAGE_KEY);

    expect(restored.map(session => session.kiloSessionId)).toEqual([SYNCING_ID, FAILED_ID]);
    expect(restored[0]?.request).toEqual(withRequestExtras.request);
    expect(restored[1]).toEqual(failed);
  });

  it('loads legacy failed records missing optional and defaulted failure fields', () => {
    values.set(
      STORAGE_KEY,
      JSON.stringify([
        {
          ...syncing,
          sync: {
            state: 'failed',
            message: 'Connection failed. Please retry in a moment.',
          },
        },
        {
          ...failed,
          sync: {
            state: 'failed',
            message: 'Connection failed. Please retry in a moment.',
            retrySameAttempt: true,
            billingFailure: null,
          },
        },
      ])
    );

    const restored = readStoredLocalSessions(STORAGE_KEY);

    expect(restored.map(session => session.sync)).toEqual([
      {
        state: 'failed',
        message: 'Connection failed. Please retry in a moment.',
        retrySameAttempt: false,
        billingFailure: null,
      },
      {
        state: 'failed',
        message: 'Connection failed. Please retry in a moment.',
        retrySameAttempt: true,
        billingFailure: null,
      },
    ]);
  });

  it('returns an empty list for invalid JSON or non-array data', () => {
    values.set(STORAGE_KEY, '{not json');
    expect(readStoredLocalSessions(STORAGE_KEY)).toEqual([]);

    values.set(STORAGE_KEY, JSON.stringify({ ...syncing }));
    expect(readStoredLocalSessions(STORAGE_KEY)).toEqual([]);
  });
});
