/* eslint-disable max-lines -- the persist/refresh/failure-listing suites share one KV harness */

// Dismiss-draft persistence contract: the hook writes the draft on persist,
// clears it on clear, and re-hydrates the stored value on remount — so a
// pre-accept failure survives navigation and an accepted dismissal does not.

import * as Sentry from '@sentry/react-native';
import { createElement, useEffect } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  isSecurityDismissDraft,
  listSecurityDismissFailures,
  securityDismissFailureCopy,
  useSecurityDismissDraft,
  useSecurityDismissFailures,
} from './use-security-dismiss-draft';
import { flushDraft, resetDraftTimersForTests } from '@/lib/persist/drafts';
import { setBreadcrumbSink, type TelemetryBreadcrumb } from '@/lib/telemetry/error-sink';
import { TRIAL_ENDED_BILLING_COPY_KEY, TRIAL_ENDED_COPY_KEY } from '@/lib/trial-refusal-copy';
import {
  armInMemoryEncryptedKv,
  kvMock,
  inMemoryEncryptedKvStore as kvStore,
  seedInMemoryEncryptedKv,
  storageKey,
} from '@/test/in-memory-encrypted-kv';

vi.mock('@/lib/persist/encrypted-kv', async () => {
  const shared = await import('@/test/in-memory-encrypted-kv');
  return shared.kvMock;
});
const currentUser = vi.hoisted(() => ({
  userId: 'u1' as string | undefined,
  isLoading: false,
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => currentUser,
}));
vi.mock('@sentry/react-native', () => ({
  captureException: vi.fn(),
}));
// The hook now flushes on unmount/background via useDraftFlushOnBackground,
// which imports AppState from react-native (Flow source trips rolldown's SSR
// transform in node env).
vi.mock('react-native', () => ({
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));

afterEach(() => {
  setBreadcrumbSink(null);
});

beforeEach(() => {
  vi.clearAllMocks();
  armInMemoryEncryptedKv();
  resetDraftTimersForTests();
  currentUser.userId = 'u1';
  currentUser.isLoading = false;
});

describe('isSecurityDismissDraft', () => {
  it('accepts a well-formed dismiss draft', () => {
    expect(
      isSecurityDismissDraft({ reason: 'not_used', comment: '', lastError: null, retryable: null })
    ).toBe(true);
    expect(
      isSecurityDismissDraft({
        reason: 'not_used',
        comment: 'x',
        lastError: 'boom',
        retryable: true,
      })
    ).toBe(true);
  });

  it('rejects malformed values', () => {
    expect(isSecurityDismissDraft(null)).toBe(false);
    expect(isSecurityDismissDraft('x')).toBe(false);
    expect(
      isSecurityDismissDraft({ reason: 1, comment: '', lastError: null, retryable: null })
    ).toBe(false);
    expect(
      isSecurityDismissDraft({ reason: 'r', comment: '', lastError: 5, retryable: null })
    ).toBe(false);
    expect(
      isSecurityDismissDraft({ reason: 'r', comment: '', lastError: null, retryable: 'yes' })
    ).toBe(false);
  });
});

describe('listSecurityDismissFailures', () => {
  it('returns only failed dismiss drafts in the scope', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'boom', retryable: true })
    );
    // A different scope and a non-failed draft are both skipped.
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:org-1:f2',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'other', retryable: false })
    );
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f3',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: null, retryable: null })
    );

    await expect(listSecurityDismissFailures('u1', 'personal')).resolves.toEqual([
      { findingId: 'f1', lastError: 'boom', lastErrorKey: null, retryable: true },
    ]);
  });

  it('reads all matching drafts in one batched getItems call and preserves list order', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f2',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'first', retryable: false })
    );
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({
        reason: 'not_used',
        comment: '',
        lastError: 'second',
        lastErrorKey: 'securityAgent.mutations.syncInProgress',
        retryable: true,
      })
    );
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f3',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: null, retryable: null })
    );
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:org-1:f4',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'other', retryable: true })
    );

    await expect(listSecurityDismissFailures('u1', 'personal')).resolves.toEqual([
      { findingId: 'f2', lastError: 'first', lastErrorKey: null, retryable: false },
      {
        findingId: 'f1',
        lastError: 'second',
        lastErrorKey: 'securityAgent.mutations.syncInProgress',
        retryable: true,
      },
    ]);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    expect(kvMock.getItems).toHaveBeenCalledWith('draft:u1', [
      'security-dismiss:personal:f2',
      'security-dismiss:personal:f1',
      'security-dismiss:personal:f3',
    ]);
    expect(kvMock.getItem).not.toHaveBeenCalled();
  });

  it('returns an empty list without a batch read when no entry matches the scope', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:org-1:f1',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'other', retryable: true })
    );
    seedInMemoryEncryptedKv('draft:u1', 'unrelated', JSON.stringify('text'));

    await expect(listSecurityDismissFailures('u1', 'personal')).resolves.toEqual([]);
    expect(kvMock.getItems).not.toHaveBeenCalled();
    expect(kvMock.getItem).not.toHaveBeenCalled();
  });

  it('reports a batch read rejection and returns an empty list', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'boom', retryable: true })
    );
    kvMock.getItems.mockRejectedValueOnce(new Error('batch read failed'));

    await expect(listSecurityDismissFailures('u1', 'personal')).resolves.toEqual([]);
    expect(kvMock.getItem).not.toHaveBeenCalled();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'drafts', 'error.operation': 'read' },
    });
  });

  it('demotes a storage environment batch read rejection to a breadcrumb', async () => {
    const breadcrumbs: TelemetryBreadcrumb[] = [];
    setBreadcrumbSink(breadcrumb => {
      breadcrumbs.push(breadcrumb);
    });
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'boom', retryable: true })
    );
    kvMock.getItems.mockRejectedValueOnce(new Error('SQLITE_FULL: database or disk is full'));

    await expect(listSecurityDismissFailures('u1', 'personal')).resolves.toEqual([]);
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(breadcrumbs).toEqual([
      {
        category: 'drafts',
        level: 'warning',
        message: 'draft storage skipped for device storage limit',
        data: { operation: 'read' },
      },
    ]);
  });
});

type HookResult = ReturnType<typeof useSecurityDismissDraft>;

let latest: HookResult | undefined = undefined;
let probeRenderCount = 0;

function Probe({ scope, findingId }: Readonly<{ scope: string; findingId: string }>) {
  probeRenderCount += 1;
  const result = useSecurityDismissDraft(scope, findingId);
  useEffect(() => {
    latest = result;
  });
  return null;
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolveValue: (value: T) => void = () => undefined;
  const promise = new Promise<T>(resolve => {
    resolveValue = resolve;
  });
  return { promise, resolve: resolveValue };
}

async function settleDeferred<T>(deferredValue: Deferred<T>, value: T): Promise<void> {
  await act(async () => {
    deferredValue.resolve(value);
    await deferredValue.promise;
  });
  await flushAsync();
}

function storedDraft(comment: string): string {
  return JSON.stringify({
    reason: 'not_used',
    comment,
    lastError: null,
    lastErrorKey: null,
    retryable: null,
  });
}

async function waitForHydrated(): Promise<void> {
  const isHydrated = () => latest?.hydrated === true;
  for (let i = 0; i < 20 && !isHydrated(); i += 1) {
    // eslint-disable-next-line no-await-in-loop -- polling must flush and re-check sequentially between act cycles
    await flushAsync();
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 20 && !predicate(); i += 1) {
    // eslint-disable-next-line no-await-in-loop -- polling must flush and re-check sequentially between act cycles
    await flushAsync();
  }
}

type FailuresResult = ReturnType<typeof useSecurityDismissFailures>;

let latestFailures: FailuresResult | undefined = undefined;

function ProbeFailures({ scope }: Readonly<{ scope: string }>) {
  const result = useSecurityDismissFailures(scope);
  useEffect(() => {
    latestFailures = result;
  });
  return null;
}

describe('useSecurityDismissDraft remount', () => {
  it('restores the stored error after a remount following onError', async () => {
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await waitForHydrated();
    expect(latest?.draft).toBeNull();

    // Simulate onError: persist the failure, then force the debounced write.
    act(() => {
      latest?.persist({
        reason: 'not_used',
        comment: '',
        lastError: 'boom',
        lastErrorKey: null,
        retryable: true,
      });
    });
    await flushDraft('u1', 'security-dismiss:personal:f1');

    // Remount: the stored error must come back.
    act(() => {
      holder.current?.unmount();
    });
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await waitForHydrated();

    expect(latest?.draft).toEqual({
      reason: 'not_used',
      comment: '',
      lastError: 'boom',
      lastErrorKey: null,
      retryable: true,
    });
  });

  it('shows no draft after a remount following accept (clear)', async () => {
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await waitForHydrated();

    act(() => {
      latest?.persist({
        reason: 'not_used',
        comment: '',
        lastError: null,
        lastErrorKey: null,
        retryable: null,
      });
    });
    await flushDraft('u1', 'security-dismiss:personal:f1');

    // Simulate accept: clear the draft.
    act(() => {
      latest?.clear();
    });

    act(() => {
      holder.current?.unmount();
    });
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await waitForHydrated();

    expect(latest?.draft).toBeNull();
  });
});

describe('useSecurityDismissDraft save', () => {
  it('saves the draft without re-rendering once hydrated', async () => {
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await waitForHydrated();

    probeRenderCount = 0;
    act(() => {
      latest?.save({
        reason: 'not_used',
        comment: 'typed note',
        lastError: null,
        lastErrorKey: null,
        retryable: null,
      });
    });

    expect(probeRenderCount).toBe(0);

    await flushDraft('u1', 'security-dismiss:personal:f1');
    act(() => {
      holder.current?.unmount();
    });
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await waitForHydrated();

    expect(latest?.draft?.comment).toBe('typed note');
  });

  it('hydrates and supersedes a pending read when saved before hydration settles', async () => {
    const pendingRead = deferred<string | null>();
    kvMock.getItem.mockImplementation(() => pendingRead.promise);
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    expect(latest?.hydrated).toBe(false);

    act(() => {
      latest?.save({
        reason: 'not_used',
        comment: 'typed over pending read',
        lastError: null,
        lastErrorKey: null,
        retryable: null,
      });
    });
    expect(latest?.draft?.comment).toBe('typed over pending read');
    expect(latest?.hydrated).toBe(true);

    await settleDeferred(pendingRead, storedDraft('stale stored read'));
    expect(latest?.draft?.comment).toBe('typed over pending read');
    expect(latest?.hydrated).toBe(true);
  });
});

describe('useSecurityDismissDraft identity isolation', () => {
  it('clears the previous scope draft synchronously and hydrates the new scope', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({
        reason: 'not_used',
        comment: 'personal note',
        lastError: null,
        lastErrorKey: null,
        retryable: null,
      })
    );
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:org-1:f1',
      JSON.stringify({
        reason: 'spam',
        comment: 'org note',
        lastError: null,
        lastErrorKey: null,
        retryable: null,
      })
    );
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await waitForHydrated();
    expect(latest?.draft?.comment).toBe('personal note');

    act(() => {
      holder.current?.update(createElement(Probe, { scope: 'org-1', findingId: 'f1' }));
    });

    expect(latest?.draft).toBeNull();
    expect(latest?.hydrated).toBe(false);
    await waitForHydrated();
    expect(latest?.draft?.comment).toBe('org note');
  });

  it('replaces the previous account draft when the signed-in account changes', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({
        reason: 'not_used',
        comment: 'account one',
        lastError: null,
        lastErrorKey: null,
        retryable: null,
      })
    );
    seedInMemoryEncryptedKv(
      'draft:u2',
      'security-dismiss:personal:f1',
      JSON.stringify({
        reason: 'spam',
        comment: 'account two',
        lastError: null,
        lastErrorKey: null,
        retryable: null,
      })
    );
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await waitForHydrated();
    expect(latest?.draft?.comment).toBe('account one');

    currentUser.userId = 'u2';
    act(() => {
      holder.current?.update(createElement(Probe, { scope: 'personal', findingId: 'f1' }));
    });

    expect(latest?.draft).toBeNull();
    expect(latest?.hydrated).toBe(false);
    await waitForHydrated();
    expect(latest?.draft?.comment).toBe('account two');
  });

  it.each([
    {
      label: 'scope',
      from: { scope: 'personal', findingId: 'f1' },
      to: { scope: 'org-1', findingId: 'f1' },
    },
    {
      label: 'finding',
      from: { scope: 'personal', findingId: 'f1' },
      to: { scope: 'personal', findingId: 'f2' },
    },
  ])('ignores a delayed read started before the $label changed', async ({ from, to }) => {
    const oldRead = deferred<string | null>();
    const newRead = deferred<string | null>();
    const oldKey = `security-dismiss:${from.scope}:${from.findingId}`;
    const newKey = `security-dismiss:${to.scope}:${to.findingId}`;
    kvMock.getItem.mockImplementation((_scope, k) => {
      if (k === oldKey) {
        return oldRead.promise;
      }
      if (k === newKey) {
        return newRead.promise;
      }
      return Promise.resolve(null);
    });

    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(createElement(Probe, from));
    });
    await flushAsync();
    act(() => {
      holder.current?.update(createElement(Probe, to));
    });
    expect(latest?.draft).toBeNull();
    expect(latest?.hydrated).toBe(false);

    await settleDeferred(oldRead, storedDraft('stale previous target'));
    expect(latest?.draft).toBeNull();
    expect(latest?.hydrated).toBe(false);

    await settleDeferred(newRead, storedDraft('fresh current target'));
    expect(latest?.draft?.comment).toBe('fresh current target');
    expect(latest?.hydrated).toBe(true);
  });

  it('ignores a delayed read started before the signed-in account changed', async () => {
    const oldRead = deferred<string | null>();
    const newRead = deferred<string | null>();
    kvMock.getItem.mockImplementation(scope => {
      if (scope === 'draft:u1') {
        return oldRead.promise;
      }
      if (scope === 'draft:u2') {
        return newRead.promise;
      }
      return Promise.resolve(null);
    });

    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    currentUser.userId = 'u2';
    act(() => {
      holder.current?.update(createElement(Probe, { scope: 'personal', findingId: 'f1' }));
    });
    expect(latest?.draft).toBeNull();
    expect(latest?.hydrated).toBe(false);

    await settleDeferred(oldRead, storedDraft('stale previous account'));
    expect(latest?.draft).toBeNull();
    expect(latest?.hydrated).toBe(false);

    await settleDeferred(newRead, storedDraft('fresh new account'));
    expect(latest?.draft?.comment).toBe('fresh new account');
    expect(latest?.hydrated).toBe(true);
  });

  it('keeps an edit and hydrates when persist supersedes a pending read', async () => {
    const pendingRead = deferred<string | null>();
    kvMock.getItem.mockImplementation(() => pendingRead.promise);
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    expect(latest?.hydrated).toBe(false);

    act(() => {
      latest?.persist({
        reason: 'not_used',
        comment: 'typed over pending read',
        lastError: null,
        lastErrorKey: null,
        retryable: null,
      });
    });
    expect(latest?.draft?.comment).toBe('typed over pending read');
    expect(latest?.hydrated).toBe(true);

    await settleDeferred(pendingRead, storedDraft('stale stored read'));
    expect(latest?.draft?.comment).toBe('typed over pending read');
    expect(latest?.hydrated).toBe(true);
  });

  it('keeps the draft empty and hydrates when clear supersedes a pending read', async () => {
    const storedFailure = JSON.stringify({
      reason: 'not_used',
      comment: 'stale stored read',
      lastError: null,
      lastErrorKey: null,
      retryable: null,
    });
    const pendingRead = deferred<string | null>();
    kvMock.getItem.mockImplementation(() => pendingRead.promise);
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    expect(latest?.hydrated).toBe(false);

    act(() => {
      latest?.clear();
    });
    expect(latest?.draft).toBeNull();
    expect(latest?.hydrated).toBe(true);

    await settleDeferred(pendingRead, storedFailure);
    expect(latest?.draft).toBeNull();
    expect(latest?.hydrated).toBe(true);
  });

  it('stays unhydrated while identity is loading and clears when signed out', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({
        reason: 'not_used',
        comment: 'account note',
        lastError: null,
        lastErrorKey: null,
        retryable: null,
      })
    );
    currentUser.userId = undefined;
    currentUser.isLoading = true;
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await flushAsync();
    expect(latest?.draft).toBeNull();
    expect(latest?.hydrated).toBe(false);

    currentUser.isLoading = false;
    act(() => {
      holder.current?.update(createElement(Probe, { scope: 'personal', findingId: 'f1' }));
    });
    await waitForHydrated();
    expect(latest?.draft).toBeNull();
  });

  it('clears the draft on sign-out even when the identity read is still loading', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({
        reason: 'not_used',
        comment: 'account note',
        lastError: null,
        lastErrorKey: null,
        retryable: null,
      })
    );
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await waitForHydrated();
    expect(latest?.draft?.comment).toBe('account note');

    currentUser.userId = undefined;
    currentUser.isLoading = true;
    act(() => {
      holder.current?.update(createElement(Probe, { scope: 'personal', findingId: 'f1' }));
    });

    expect(latest?.draft).toBeNull();
    expect(latest?.hydrated).toBe(false);
  });
});

describe('useSecurityDismissDraft refresh and flush', () => {
  it('refresh re-reads the stored draft without a remount', async () => {
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await waitForHydrated();
    expect(latest?.draft).toBeNull();

    // A failure lands in the store after mount (as if the dismiss sheet
    // persisted it); refresh must surface it without a remount.
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'boom', retryable: true })
    );

    act(() => {
      latest?.refresh();
    });
    await waitFor(() => latest?.draft?.lastError === 'boom');

    // A legacy draft recorded before `lastErrorKey` existed has no field.
    expect(latest?.draft).toEqual({
      reason: 'not_used',
      comment: '',
      lastError: 'boom',
      retryable: true,
    });
    expect('lastErrorKey' in (latest?.draft ?? {})).toBe(false);
  });

  it('flushes the pending write on unmount so a kill inside the window does not drop it', async () => {
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await waitForHydrated();

    act(() => {
      latest?.persist({
        reason: 'not_used',
        comment: '',
        lastError: 'boom',
        lastErrorKey: null,
        retryable: true,
      });
    });
    // No manual flush: unmount must flush the pending debounced write.
    act(() => {
      holder.current?.unmount();
    });
    await waitFor(
      () => kvStore.get(storageKey('draft:u1', 'security-dismiss:personal:f1')) !== undefined
    );

    // Remount: the flushed draft must come back.
    act(() => {
      holder.current = TestRenderer.create(
        createElement(Probe, { scope: 'personal', findingId: 'f1' })
      );
    });
    await waitForHydrated();

    expect(latest?.draft).toEqual({
      reason: 'not_used',
      comment: '',
      lastError: 'boom',
      lastErrorKey: null,
      retryable: true,
    });
  });
});

describe('useSecurityDismissFailures refresh', () => {
  it('refresh re-reads the scope failures without a remount', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'boom', retryable: true })
    );

    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(createElement(ProbeFailures, { scope: 'personal' }));
    });
    await waitFor(() => latestFailures?.failures.length === 1);
    expect(latestFailures?.failures).toEqual([
      { findingId: 'f1', lastError: 'boom', lastErrorKey: null, retryable: true },
    ]);

    // A second failure lands in the store after mount; refresh must surface it.
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f2',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'other', retryable: false })
    );

    act(() => {
      latestFailures?.refresh();
    });
    await waitFor(() => latestFailures?.failures.length === 2);

    expect(latestFailures?.failures).toEqual([
      { findingId: 'f1', lastError: 'boom', lastErrorKey: null, retryable: true },
      { findingId: 'f2', lastError: 'other', lastErrorKey: null, retryable: false },
    ]);
  });

  it('reports a storage rejection on refresh and preserves the existing failures', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'boom', retryable: true })
    );

    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(createElement(ProbeFailures, { scope: 'personal' }));
    });
    await waitFor(() => latestFailures?.failures.length === 1);
    const preserved = latestFailures?.failures;

    kvMock.listEntries.mockRejectedValueOnce(new Error('storage read failed'));
    act(() => {
      latestFailures?.refresh();
    });
    await waitFor(() => vi.mocked(Sentry.captureException).mock.calls.length > 0);

    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'drafts', 'error.operation': 'read' },
    });
    expect(latestFailures?.failures).toEqual(preserved);
  });

  it('demotes a storage environment rejection to a breadcrumb instead of Sentry', async () => {
    const breadcrumbs: TelemetryBreadcrumb[] = [];
    setBreadcrumbSink(breadcrumb => {
      breadcrumbs.push(breadcrumb);
    });
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'boom', retryable: true })
    );

    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(createElement(ProbeFailures, { scope: 'personal' }));
    });
    await waitFor(() => latestFailures?.failures.length === 1);
    const preserved = latestFailures?.failures;

    kvMock.listEntries.mockRejectedValueOnce(new Error('SQLITE_FULL: database or disk is full'));
    act(() => {
      latestFailures?.refresh();
    });
    await waitFor(() => breadcrumbs.length > 0);

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(breadcrumbs).toEqual([
      {
        category: 'drafts',
        level: 'warning',
        message: 'draft storage skipped for device storage limit',
        data: { operation: 'read' },
      },
    ]);
    expect(latestFailures?.failures).toEqual(preserved);
  });

  it('re-translates a stored failure through its recorded catalog key', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({
        reason: 'not_used',
        comment: '',
        lastError: 'A security sync is already in progress. Please try again.',
        lastErrorKey: 'securityAgent.mutations.syncInProgress',
        retryable: true,
      })
    );

    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(createElement(ProbeFailures, { scope: 'personal' }));
    });
    await waitFor(() => latestFailures?.failures.length === 1);

    const failure = latestFailures?.failures[0];
    expect(failure?.lastErrorKey).toBe('securityAgent.mutations.syncInProgress');
    if (!failure) {
      throw new Error('expected one stored failure');
    }
    expect(securityDismissFailureCopy(failure, false)).toBe(
      i18n.t('securityAgent.mutations.syncInProgress')
    );
  });

  it('clears the previous scope failures while the new scope read is pending', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({
        reason: 'not_used',
        comment: '',
        lastError: 'personal boom',
        retryable: true,
      })
    );
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:org-1:f1',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'org boom', retryable: true })
    );

    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(createElement(ProbeFailures, { scope: 'personal' }));
    });
    await waitFor(() => latestFailures?.failures.length === 1);
    expect(latestFailures?.failures[0]?.lastError).toBe('personal boom');

    act(() => {
      holder.current?.update(createElement(ProbeFailures, { scope: 'org-1' }));
    });

    expect(latestFailures?.failures).toEqual([]);
    await waitFor(() => latestFailures?.failures[0]?.lastError === 'org boom');
    expect(latestFailures?.failures[0]?.lastError).toBe('org boom');
  });

  it('resets failures on account change and sign-out, and ignores stale account reads', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'u1 boom', retryable: true })
    );
    seedInMemoryEncryptedKv(
      'draft:u2',
      'security-dismiss:personal:f2',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'u2 boom', retryable: true })
    );
    const u1Entries = deferred<{ k: string; updatedAt: number }[]>();
    const u2Entries = deferred<{ k: string; updatedAt: number }[]>();
    kvMock.listEntries.mockImplementationOnce(() => u1Entries.promise);
    kvMock.listEntries.mockImplementationOnce(() => u2Entries.promise);

    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(createElement(ProbeFailures, { scope: 'personal' }));
    });

    currentUser.userId = 'u2';
    act(() => {
      holder.current?.update(createElement(ProbeFailures, { scope: 'personal' }));
    });
    expect(latestFailures?.failures).toEqual([]);

    await settleDeferred(u1Entries, [{ k: 'security-dismiss:personal:f1', updatedAt: 1 }]);
    expect(latestFailures?.failures).toEqual([]);

    await settleDeferred(u2Entries, [{ k: 'security-dismiss:personal:f2', updatedAt: 2 }]);
    await waitFor(() => latestFailures?.failures[0]?.lastError === 'u2 boom');
    expect(latestFailures?.failures).toEqual([
      { findingId: 'f2', lastError: 'u2 boom', lastErrorKey: null, retryable: true },
    ]);

    currentUser.userId = undefined;
    act(() => {
      holder.current?.update(createElement(ProbeFailures, { scope: 'personal' }));
    });
    expect(latestFailures?.failures).toEqual([]);
  });

  it('ignores a stale failure read that resolves after clear', async () => {
    const storedFailure = JSON.stringify({
      reason: 'not_used',
      comment: '',
      lastError: 'stale boom',
      retryable: true,
    });
    seedInMemoryEncryptedKv('draft:u1', 'security-dismiss:personal:f1', storedFailure);
    kvMock.getItems.mockImplementation((_scope, keys) => {
      const found = new Map<string, string>();
      if (keys.includes('security-dismiss:personal:f1')) {
        found.set('security-dismiss:personal:f1', storedFailure);
      }
      return Promise.resolve(found);
    });

    const firstEntries = deferred<{ k: string; updatedAt: number }[]>();
    kvMock.listEntries.mockImplementationOnce(() => firstEntries.promise);
    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(createElement(ProbeFailures, { scope: 'personal' }));
    });

    act(() => {
      latestFailures?.clear('f1');
    });
    expect(latestFailures?.failures).toEqual([]);

    await settleDeferred(firstEntries, [{ k: 'security-dismiss:personal:f1', updatedAt: 1 }]);
    expect(latestFailures?.failures).toEqual([]);
  });

  it('ignores a stale scope read that resolves after the scope changes', async () => {
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:personal:f1',
      JSON.stringify({
        reason: 'not_used',
        comment: '',
        lastError: 'personal boom',
        retryable: true,
      })
    );
    seedInMemoryEncryptedKv(
      'draft:u1',
      'security-dismiss:org-1:f1',
      JSON.stringify({ reason: 'not_used', comment: '', lastError: 'org boom', retryable: true })
    );
    const personalEntries = deferred<{ k: string; updatedAt: number }[]>();
    const orgEntries = deferred<{ k: string; updatedAt: number }[]>();
    kvMock.listEntries.mockImplementationOnce(() => personalEntries.promise);
    kvMock.listEntries.mockImplementationOnce(() => orgEntries.promise);

    const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      holder.current = TestRenderer.create(createElement(ProbeFailures, { scope: 'personal' }));
    });
    act(() => {
      holder.current?.update(createElement(ProbeFailures, { scope: 'org-1' }));
    });
    expect(latestFailures?.failures).toEqual([]);

    await settleDeferred(personalEntries, [{ k: 'security-dismiss:personal:f1', updatedAt: 1 }]);
    expect(latestFailures?.failures).toEqual([]);

    await settleDeferred(orgEntries, [{ k: 'security-dismiss:org-1:f1', updatedAt: 2 }]);
    await waitFor(() => latestFailures?.failures[0]?.lastError === 'org boom');
    expect(latestFailures?.failures).toEqual([
      { findingId: 'f1', lastError: 'org boom', lastErrorKey: null, retryable: true },
    ]);
  });
});

describe('securityDismissFailureCopy stored refusal', () => {
  // The stored key names which refusal the draft recorded, not which reader saw
  // it, so the sentence follows the role of the reader rendering the draft.
  const askAnOwnerDraft = {
    lastError: i18n.t(TRIAL_ENDED_COPY_KEY),
    lastErrorKey: TRIAL_ENDED_COPY_KEY,
  };
  const billingDraft = {
    lastError: i18n.t(TRIAL_ENDED_BILLING_COPY_KEY),
    lastErrorKey: TRIAL_ENDED_BILLING_COPY_KEY,
  };

  it('paints a stored ask-an-owner refusal as the billing sentence for a billing role', () => {
    expect(askAnOwnerDraft.lastError).not.toBe(i18n.t(TRIAL_ENDED_BILLING_COPY_KEY));
    expect(securityDismissFailureCopy(askAnOwnerDraft, true)).toBe(
      i18n.t(TRIAL_ENDED_BILLING_COPY_KEY)
    );
  });

  it('paints a stored billing refusal as the ask-an-owner sentence for a member', () => {
    expect(billingDraft.lastError).not.toBe(i18n.t(TRIAL_ENDED_COPY_KEY));
    expect(securityDismissFailureCopy(billingDraft, false)).toBe(i18n.t(TRIAL_ENDED_COPY_KEY));
  });

  it('keeps a non-refusal key and a legacy keyless sentence independent of the role', () => {
    expect(
      securityDismissFailureCopy(
        { lastError: 'boom', lastErrorKey: 'securityAgent.mutations.actionBlocked' },
        true
      )
    ).toBe(i18n.t('securityAgent.mutations.actionBlocked'));
    expect(securityDismissFailureCopy({ lastError: 'boom', lastErrorKey: null }, true)).toBe(
      'boom'
    );
    expect(securityDismissFailureCopy({ lastError: 'boom' }, true)).toBe('boom');
  });
});
