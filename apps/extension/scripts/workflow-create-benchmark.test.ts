/* eslint-disable import/no-nodejs-modules -- Creates and inspects real profile directories. */
/* eslint-disable typescript/no-unsafe-type-assertion -- cleanupAttempt only calls close() on the context; a real BrowserContext needs a browser. */
import { chromium } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { access, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupAttempt,
  CleanupBlockerError,
  createEventCollector,
  isTerminalLastEvent,
  launchContext,
  snapshotTurn,
  StorageParseError,
  TimeoutError,
  withTimeout,
} from './workflow-create-benchmark.ts';

const operatorAction = 'delete the throwaway profile and revoke the Kilo session this run used';

/** A throwaway profile with the extension storage the CLI token would sit in. */
const makeProfileDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'kilo-bench-cleanup-test-'));
  await writeFile(join(dir, 'kilo-auth-storage.json'), '{"token":"placeholder"}');
  return dir;
};

/** Narrowed to the only member cleanupAttempt uses. */
const fakeContext = (close: () => Promise<void>): BrowserContext =>
  ({ close }) as unknown as BrowserContext;

/** 'present', 'ENOENT', or another access error code. */
const probe = async (path: string): Promise<string> => {
  try {
    await access(path);
    return 'present';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? 'unknown-error';
  }
};

/** The rejection reason, or null when the call resolves. */
const captureFailure = async (op: Promise<void>): Promise<unknown> => {
  try {
    await op;
    return null;
  } catch (error) {
    return error;
  }
};

const removeDir = async (dir: string): Promise<void> => {
  try {
    await chmod(dir, 0o700);
  } catch {
    // Already unreadable or gone; the recursive removal below is the cleanup.
  }
  await rm(dir, { force: true, recursive: true });
};

describe('benchmark cleanup', () => {
  it('deletes the profile after the context close exceeds its cap', async () => {
    const dir = await makeProfileDir();
    try {
      const beforeCleanup = await probe(dir);
      const neverSettles = Promise.withResolvers<void>().promise;
      const failure = await captureFailure(
        cleanupAttempt(
          fakeContext(() => neverSettles),
          dir,
          undefined,
          null,
          {
            settlementCapMs: 30,
          }
        )
      );

      expect(failure).toBeInstanceOf(CleanupBlockerError);
      const blocker = failure as CleanupBlockerError;
      expect(blocker.message.startsWith(operatorAction)).toBe(true);
      expect(blocker.message).toContain('context close exceeded the 30ms cleanup cap');
      expect({
        outcome: blocker.outcome,
        profilePath: blocker.profilePath,
      }).toStrictEqual({ outcome: 'browser-unsettled', profilePath: dir });
      const afterCleanup = await probe(dir);
      expect({ after: afterCleanup, before: beforeCleanup }).toStrictEqual({
        after: 'ENOENT',
        before: 'present',
      });
    } finally {
      await removeDir(dir);
    }
  });

  it('deletes the profile after a normal context close', async () => {
    const dir = await makeProfileDir();
    try {
      await cleanupAttempt(
        fakeContext(() => Promise.resolve()),
        dir,
        undefined,
        null
      );
      await expect(probe(dir), 'a settled close must still remove the profile').resolves.toBe(
        'ENOENT'
      );
    } finally {
      await removeDir(dir);
    }
  });

  it('reports the surviving profile when removal cannot finish', async () => {
    const dir = await makeProfileDir();
    try {
      const failure = await captureFailure(
        cleanupAttempt(undefined, dir, undefined, null, {
          removalCapMs: 10_000,
          // Privilege-independent failure: a root runner ignores file modes.
          removeProfile: () => Promise.reject(new Error('EACCES: permission denied, unlink')),
        })
      );

      expect(failure).toBeInstanceOf(CleanupBlockerError);
      const blocker = failure as CleanupBlockerError;
      expect(blocker.message.startsWith(operatorAction)).toBe(true);
      expect(blocker.outcome).toBe('profile-unverified');
      expect(blocker.profilePath).toBe(dir);
      const survivingProfile = await probe(dir);
      expect({ survivingProfile }).toStrictEqual({ survivingProfile: 'present' });
    } finally {
      await removeDir(dir);
    }
  });
});

const fakeStoragePage = (storage: Record<string, unknown>): Page =>
  ({
    evaluate: (_fn: unknown, key: string) => Promise.resolve(storage[key]),
    getByRole: () => ({ count: () => Promise.resolve(0) }),
    locator: () => ({ count: () => Promise.resolve(0) }),
  }) as unknown as Page;

const serviceWorker = {
  url: () => 'chrome-extension://bench-extension/service-worker.js',
};

const fakeBrowserContext = (close: () => Promise<void> = () => Promise.resolve()): BrowserContext =>
  ({
    close,
    serviceWorkers: () => [serviceWorker],
    waitForEvent: () => Promise.resolve(serviceWorker),
  }) as unknown as BrowserContext;

const originalLaunchPersistentContext = chromium.launchPersistentContext;

const mockLaunchPersistentContext = (
  impl: (headless: boolean) => Promise<BrowserContext>
): void => {
  chromium.launchPersistentContext = (_dir: string, options?: { headless?: boolean }) =>
    impl(options?.headless === true);
};

afterEach(() => {
  chromium.launchPersistentContext = originalLaunchPersistentContext;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('benchmark conversation events', () => {
  it('strips unknown keys and normalizes events when reading a snapshot', async () => {
    const page = fakeStoragePage({
      kiloAgentConversations: {
        activeConversationId: 'c1',
        conversations: [
          {
            id: 'c1',
            updatedAt: '2026-01-01T00:00:00.000Z',
            events: [
              { id: 'e1', type: 'message', role: 'user', text: 'hello', ignored: true },
              { id: 'e2', type: 'tool-call', name: 'save_workflow', extra: 'drop' },
              {
                id: 'e3',
                type: 'tool-result',
                ok: true,
                toolCallId: 'e2',
                value: { saved: true },
                ignored: 1,
              },
            ],
          },
        ],
      },
    });

    const snapshot = await snapshotTurn(page);

    expect(snapshot.events).toStrictEqual([
      { id: 'e1', type: 'message', role: 'user', text: 'hello' },
      { arguments: {}, id: 'e2', name: 'save_workflow', type: 'tool-call' },
      { id: 'e3', ok: true, toolCallId: 'e2', type: 'tool-result', value: { saved: true } },
    ]);
    expect(snapshot.lastEvent).toStrictEqual({
      id: 'e3',
      ok: true,
      toolCallId: 'e2',
      type: 'tool-result',
      value: { saved: true },
    });
  });

  it('rejects invalid events at the storage-read boundary', async () => {
    const page = fakeStoragePage({
      kiloAgentConversations: {
        activeConversationId: 'c1',
        conversations: [
          {
            id: 'c1',
            events: [{ id: 'bad', type: 'tool-call' }],
          },
        ],
      },
    });

    await expect(snapshotTurn(page)).rejects.toBeInstanceOf(StorageParseError);
  });

  it('deduplicates events, records offsets, and detects the first save success', () => {
    const collector = createEventCollector();
    collector.ingest(
      [
        { id: '', type: 'message', role: 'user' },
        { id: 'call', type: 'tool-call', arguments: {}, name: 'save_workflow' },
        { id: 'call', type: 'tool-call', arguments: {}, name: 'other' },
        {
          id: 'result',
          type: 'tool-result',
          ok: true,
          toolCallId: 'call',
          value: { saved: true },
        },
      ],
      100
    );

    expect(collector.events.map(event => event.id)).toStrictEqual(['call', 'result']);
    expect(collector.offsetByEventId.get('call')).toBe(100);
    expect(collector.toolNameByCallId.get('call')).toBe('save_workflow');
    expect(collector.saveSeenAtMs).toBe(100);
    expect(collector.hasSaveSuccess()).toBe(true);

    collector.ingest(
      [
        {
          id: 'second-result',
          type: 'tool-result',
          ok: true,
          toolCallId: 'call',
          value: { saved: true },
        },
      ],
      200
    );
    expect(collector.saveSeenAtMs).toBe(100);
  });

  it('classifies terminal events from typed events', () => {
    expect(isTerminalLastEvent(undefined)).toBe(false);
    expect(isTerminalLastEvent({ id: 'm1', type: 'message', role: 'user' })).toBe(false);
    expect(isTerminalLastEvent({ id: 'm2', type: 'message', role: 'assistant' })).toBe(true);
    expect(isTerminalLastEvent({ id: 't1', type: 'tool-result', ok: true, toolCallId: 'c' })).toBe(
      true
    );
  });
});

describe('benchmark timeout handling', () => {
  it('rejects with TimeoutError when the timeout fires', async () => {
    vi.useFakeTimers();
    const pending = withTimeout(Promise.withResolvers<void>().promise, 1000, 'operation timed out');
    const assertion = expect(pending).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
  });

  it('falls back directly to headless when headed launch rejects with a settle-like message', async () => {
    const headed = Promise.reject<BrowserContext>(
      new Error('the headed browser launch did not settle and timed out')
    );
    let headedThenCalls = 0;
    const originalThen = headed.then.bind(headed);
    Object.defineProperty(headed, 'then', {
      value: (...args: Parameters<typeof headed.then>) => {
        headedThenCalls += 1;
        return originalThen(...args);
      },
    });
    const headlessContext = fakeBrowserContext();
    mockLaunchPersistentContext(headless => (headless ? Promise.resolve(headlessContext) : headed));

    const result = await launchContext('/tmp/kilo-bench-profile');

    expect(result).toMatchObject({ kind: 'ready', headless: true, context: headlessContext });
    expect(headedThenCalls).toBe(1);
  });

  it('returns failed instead of pending-cleanup when headed close rejects with a timeout-like message', async () => {
    vi.useFakeTimers();
    const headed = Promise.withResolvers<BrowserContext>();
    const closeError = new Error('headed browser close timed out');
    const headedContext = fakeBrowserContext(() => Promise.reject(closeError));
    mockLaunchPersistentContext(() => headed.promise);

    const pending = launchContext('/tmp/kilo-bench-profile');
    await vi.advanceTimersByTimeAsync(60_000);
    headed.resolve(headedContext);
    const result = await pending;

    expect(result).toMatchObject({
      kind: 'failed',
      headless: false,
      context: headedContext,
      cleanupFailure: closeError.message,
    });
  });

  it('falls back to headless when the headed settle wait rejects with a non-timeout error', async () => {
    vi.useFakeTimers();
    const headed = Promise.withResolvers<BrowserContext>();
    const headlessContext = fakeBrowserContext();
    mockLaunchPersistentContext(headless =>
      headless ? Promise.resolve(headlessContext) : headed.promise
    );

    const pending = launchContext('/tmp/kilo-bench-profile');
    await vi.advanceTimersByTimeAsync(60_000);
    headed.reject(new Error('did not settle'));
    const result = await pending;

    expect(result).toMatchObject({ kind: 'ready', headless: true, context: headlessContext });
  });

  it('returns failed without pending-cleanup when headless launch rejects immediately', async () => {
    const headedError = new Error('headed launch failed');
    const headlessError = new Error('browser launch timed out after 60s');
    mockLaunchPersistentContext(headless =>
      headless ? Promise.reject(headlessError) : Promise.reject(headedError)
    );

    const result = await launchContext('/tmp/kilo-bench-profile');

    expect(result).toMatchObject({ kind: 'failed', headless: true, error: headlessError });
    expect('pendingCleanup' in result).toBe(false);
  });

  it('returns pending-cleanup when the headless launch times out', async () => {
    vi.useFakeTimers();
    const headedError = new Error('headed launch failed');
    const headless = Promise.withResolvers<BrowserContext>();
    mockLaunchPersistentContext(headlessFlag =>
      headlessFlag ? headless.promise : Promise.reject(headedError)
    );

    const pending = launchContext('/tmp/kilo-bench-profile');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending;

    expect(result).toMatchObject({ kind: 'pending-cleanup', headless: true });
  });

  it('returns pending-cleanup when the headed launch never settles', async () => {
    vi.useFakeTimers();
    const headed = Promise.withResolvers<BrowserContext>();
    mockLaunchPersistentContext(() => headed.promise);

    const pending = launchContext('/tmp/kilo-bench-profile');
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await pending;

    if (result.kind !== 'pending-cleanup') {
      throw new Error(`expected pending-cleanup, received ${result.kind}`);
    }
    expect(result.error).toBeInstanceOf(TimeoutError);
  });

  it('waits for a service worker with the 30s timeout directly', async () => {
    const waitForEvent = vi.fn((_event: string, _options?: { timeout?: number }) =>
      Promise.resolve(serviceWorker)
    );
    const context = {
      close: () => Promise.resolve(),
      serviceWorkers: () => [],
      waitForEvent,
    } as unknown as BrowserContext;
    mockLaunchPersistentContext(headless =>
      headless ? Promise.resolve(context) : Promise.reject(new Error('headed failed'))
    );

    const result = await launchContext('/tmp/kilo-bench-profile');

    expect(result).toMatchObject({ kind: 'ready', headless: true, extensionId: 'bench-extension' });
    expect(waitForEvent).toHaveBeenCalledWith('serviceworker', { timeout: 30_000 });
  });
});
