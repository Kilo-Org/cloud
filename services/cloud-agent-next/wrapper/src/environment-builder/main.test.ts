import { describe, expect, it } from 'bun:test';
import type { CleanupInput } from './cleanup.js';
import {
  MAX_PENDING_LOG_BYTES,
  createEnvironmentBuildCleanup,
  createEnvironmentBuildLogger,
} from './main.js';

function cleanupInput(includeSharedCleanup?: boolean): CleanupInput {
  return {
    git: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    directory: '/tmp/repo',
    home: '/tmp/home',
    bareUrl: 'https://example.com/repo.git',
    canaries: [],
    logPath: undefined,
    ...(includeSharedCleanup === undefined ? {} : { includeSharedCleanup }),
  };
}

describe('createEnvironmentBuildLogger', () => {
  it('coalesces a burst of log calls into one async append in timestamped order', async () => {
    const appends: Array<{ path: string; data: string }> = [];
    const logger = createEnvironmentBuildLogger('/tmp/builder.log', {
      appendFile: async (path, data) => {
        appends.push({ path, data });
      },
    });

    logger.log('first');
    logger.log('second');
    logger.log('third');
    await logger.flush();

    expect(appends).toHaveLength(1);
    expect(appends[0]!.path).toBe('/tmp/builder.log');
    const lines = appends[0]!.data.split('\n').filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z first$/);
    expect(lines[1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z second$/);
    expect(lines[2]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z third$/);
  });

  it('bounds buffered bytes by evicting oldest lines while an append is stalled', async () => {
    let release!: () => void;
    const stalled = new Promise<void>(resolve => {
      release = resolve;
    });
    const chunks: string[] = [];
    const logger = createEnvironmentBuildLogger('/tmp/builder.log', {
      appendFile: async (_path, data) => {
        chunks.push(data);
        if (chunks.length === 1) await stalled;
      },
    });

    logger.log('first');
    await Promise.resolve();
    await Promise.resolve();
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain(' first\n');

    const payload = 'x'.repeat(1000);
    for (let index = 0; index < 200; index += 1) {
      logger.log(`old-${index}-${payload}`);
    }
    release();
    await logger.flush();

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    const buffered = chunks.slice(1).join('');
    expect(Buffer.byteLength(buffered)).toBeLessThanOrEqual(MAX_PENDING_LOG_BYTES);
    expect(buffered).toContain('old-199-');
    expect(buffered).not.toContain('old-0-');
  });

  it('swallows filesystem failures without rejecting and keeps logging', async () => {
    const appends: string[] = [];
    const logger = createEnvironmentBuildLogger('/tmp/builder.log', {
      appendFile: async (_path, data) => {
        appends.push(data);
        if (appends.length === 1) throw new Error('disk unavailable');
      },
    });

    logger.log('before failure');
    const failedFlush = await logger.flush();
    expect(failedFlush).toBeUndefined();
    logger.log('after failure');
    await logger.flush();

    expect(appends).toHaveLength(2);
    expect(appends[0]).toContain('before failure');
    expect(appends[1]).toContain('after failure');
  });

  it('flush waits for lines logged while the previous drain is settling', async () => {
    const appends: string[] = [];
    let resumeFirst!: () => void;
    let releaseSecond!: () => void;
    let secondStarted!: () => void;
    const secondAppendStarted = new Promise<void>(resolve => {
      secondStarted = resolve;
    });
    const logger = createEnvironmentBuildLogger('/tmp/builder.log', {
      appendFile: (_path, data) => {
        appends.push(data);
        if (appends.length === 1) {
          return new Promise<void>(resolve => {
            resumeFirst = resolve;
          });
        }
        secondStarted();
        return new Promise<void>(resolve => {
          releaseSecond = resolve;
        });
      },
    });

    logger.log('first');
    let flushed = false;
    const flushing = logger.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    resumeFirst();
    queueMicrotask(() => logger.log('late'));
    await secondAppendStarted;
    await Promise.resolve();
    expect(flushed).toBe(false);

    releaseSecond();
    await flushing;
    expect(flushed).toBe(true);
    expect(appends).toHaveLength(2);
    expect(appends[0]).toContain('first');
    expect(appends[1]).toContain('late');
  });

  it('flush waits for a line logged after the previous drain settles', async () => {
    const appends: string[] = [];
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let secondStarted!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    const secondAppendStarted = new Promise<void>(resolve => {
      secondStarted = resolve;
    });
    const logger = createEnvironmentBuildLogger('/tmp/builder.log', {
      appendFile: async (_path, data) => {
        appends.push(data);
        if (appends.length === 1) {
          await firstGate;
          queueMicrotask(() => {
            queueMicrotask(() => {
              queueMicrotask(() => logger.log('late'));
            });
          });
          return;
        }
        secondStarted();
        await new Promise<void>(resolve => {
          releaseSecond = resolve;
        });
      },
    });

    logger.log('first');
    let flushed = false;
    const flushing = logger.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    releaseFirst();
    await secondAppendStarted;
    await Promise.resolve();
    expect(flushed).toBe(false);

    releaseSecond();
    await flushing;
    expect(flushed).toBe(true);
    expect(appends).toHaveLength(2);
    expect(appends[0]).toContain('first');
    expect(appends[1]).toContain('late');
  });
});

describe('createEnvironmentBuildCleanup', () => {
  it('flushes buffered diagnostics before shared cleanup truncates the log', async () => {
    const order: string[] = [];
    const cleanup = createEnvironmentBuildCleanup(
      {
        flush: async () => {
          order.push('flush');
        },
      },
      async input => {
        order.push(`cleanup:${String(input.includeSharedCleanup)}`);
        return null;
      }
    );

    await cleanup(cleanupInput(true));
    expect(order).toEqual(['flush', 'cleanup:true']);

    order.length = 0;
    await cleanup(cleanupInput(false));
    expect(order).toEqual(['cleanup:false']);

    order.length = 0;
    await cleanup(cleanupInput());
    expect(order).toEqual(['flush', 'cleanup:undefined']);
  });
});
