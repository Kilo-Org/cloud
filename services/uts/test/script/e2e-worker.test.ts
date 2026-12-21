import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSpawnGuard, stopWorker, waitForExit, waitForHttp } from '../../scripts/e2e-worker';

type FakeChild = EventEmitter & {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
};

function fakeChild(pid: number): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  return child;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('waitForExit', () => {
  it('resolves true immediately when the child already exited', async () => {
    const child = fakeChild(101);
    child.exitCode = 0;
    expect(await waitForExit(child as unknown as ChildProcess, 1000)).toBe(true);
  });

  it('resolves true on the exit event', async () => {
    const child = fakeChild(102);
    queueMicrotask(() => child.emit('exit', 0, null));
    expect(await waitForExit(child as unknown as ChildProcess, 1000)).toBe(true);
  });

  it('resolves false on timeout and removes its exit listener', async () => {
    const child = fakeChild(103);
    expect(await waitForExit(child as unknown as ChildProcess, 10)).toBe(false);
    expect(child.listenerCount('exit')).toBe(0);
  });
});

describe('stopWorker', () => {
  it('signals the detached process group with SIGTERM and waits for exit', async () => {
    const child = fakeChild(456);
    const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      queueMicrotask(() => {
        child.signalCode = String(signal) as NodeJS.Signals;
        child.emit('exit', null, String(signal));
      });
      return true;
    });

    await stopWorker(child as unknown as ChildProcess, 50);

    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(-456, 'SIGTERM');
  });

  it('escalates to SIGKILL after the grace period', async () => {
    const child = fakeChild(457);
    const signals: Array<string | number | undefined> = [];
    const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      signals.push(signal);
      if (signal === 'SIGKILL') child.signalCode = 'SIGKILL';
      return true;
    });

    await stopWorker(child as unknown as ChildProcess, 5);

    expect(kill).toHaveBeenNthCalledWith(1, -457, 'SIGTERM');
    expect(kill).toHaveBeenNthCalledWith(2, -457, 'SIGKILL');
    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('ignores ESRCH while the Worker exits', async () => {
    vi.useFakeTimers();
    const child = fakeChild(458);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
    });

    const stopping = stopWorker(child as unknown as ChildProcess, 10);
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(5000);

    await expect(stopping).resolves.toBeUndefined();
    expect(kill).toHaveBeenNthCalledWith(1, -458, 'SIGTERM');
    expect(kill).toHaveBeenNthCalledWith(2, -458, 'SIGKILL');
  });
});

describe('waitForHttp', () => {
  it('resolves on any HTTP response', async () => {
    const server = createServer((_request, response) => {
      response.statusCode = 503;
      response.end('starting');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('expected TCP address');

    try {
      await expect(
        waitForHttp(
          `http://127.0.0.1:${address.port}/`,
          'worker did not answer',
          createSpawnGuard()
        )
      ).resolves.toBeUndefined();
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('rejects immediately with the spawn failure instead of waiting for the poll timeout', async () => {
    const guard = createSpawnGuard();
    setTimeout(() => guard.fail(new Error('wrangler dev did not start: boom')), 10);

    await expect(
      waitForHttp('http://127.0.0.1:1/', 'the Worker did not answer', guard)
    ).rejects.toThrow('wrangler dev did not start: boom');
  });
});
