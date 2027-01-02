import nodeProcess from 'node:process';
import { beforeEach, expect, it, vi } from 'vitest';

import type * as Diagnostics from '../sandbox-control/diagnostics.js';

vi.mock('../sandbox-control/diagnostics.js', async importOriginal => {
  const actual = await importOriginal<typeof Diagnostics>();
  return { ...actual, logControlDiagnostic: vi.fn() };
});

import type { SandboxProcessRecord } from '../control-plane/sandbox/sandbox-processes.js';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import { authenticationUnavailable } from './errors.js';
import { streamExec } from './exec-stream.js';

const pid = 'process-1';
const process = (status: 'running' | 'exited') =>
  ({
    pid,
    status,
    exitCode: status === 'exited' ? 0 : null,
    signal: null,
    timedOut: false,
    lastSeq: 0,
  }) as SandboxProcessRecord;
const credentials = (exp: number, revalidate = vi.fn(async () => true)) => ({
  previewCredential: { kind: 'pat', patId: 'pat-1', exp } as const,
  revalidate,
});
const frames = async (response: Response) =>
  (await response.text())
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as unknown);
const readStalledFrame = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
  let result: ReadableStreamReadResult<Uint8Array> | undefined;
  void reader.read().then(next => {
    result = next;
  });
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
  if (result === undefined) throw new Error('stream did not deliver a frame while stalled');
  if (result.done) return null;
  return JSON.parse(new TextDecoder().decode(result.value)) as unknown;
};
const readFramesUntilDone = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
  const result: unknown[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) return result;
    result.push(JSON.parse(new TextDecoder().decode(next.value)) as unknown);
  }
};
const stalledRead = () =>
  Promise.withResolvers<{
    ok: true;
    chunks: Array<{ seq: number; stream: 'stdout'; data: string }>;
    process: SandboxProcessRecord;
  }>();
const expectNoUnhandledRejection = async (reject: () => void) => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => {
    unhandled.push(reason);
  };
  nodeProcess.on('unhandledRejection', listener);
  try {
    reject();
    await new Promise<void>(resolve => setImmediate(resolve));
  } finally {
    nodeProcess.off('unhandledRejection', listener);
  }
  expect(unhandled).toEqual([]);
};

beforeEach(() => {
  vi.mocked(logControlDiagnostic).mockClear();
});

it('decodes each output chunk once and emits the exit tail before the exit frame', async () => {
  const readWorkspaceProcessOutput = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      chunks: [{ seq: 0, stream: 'stdout', data: btoa('first') }],
      process: process('exited'),
    })
    .mockResolvedValueOnce({
      ok: true,
      chunks: [{ seq: 1, stream: 'stderr', data: btoa('tail') }],
      process: process('exited'),
    })
    .mockResolvedValueOnce({
      ok: true,
      chunks: [{ seq: 2, stream: 'stdout', data: btoa('last') }],
      process: process('exited'),
    })
    .mockResolvedValueOnce({ ok: true, chunks: [], process: process('exited') });
  const control = { readWorkspaceProcessOutput };
  await expect(
    frames(streamExec(control, credentials(Date.now() / 1000 + 30), pid))
  ).resolves.toEqual([
    { type: 'start', pid },
    { type: 'output', seq: 0, stream: 'stdout', data: btoa('first'), encoding: 'base64' },
    { type: 'output', seq: 1, stream: 'stderr', data: btoa('tail'), encoding: 'base64' },
    { type: 'output', seq: 2, stream: 'stdout', data: btoa('last'), encoding: 'base64' },
    { type: 'exit', exitCode: 0, timedOut: false },
  ]);
  expect(readWorkspaceProcessOutput.mock.calls.map(([input]) => input.fromSeq)).toEqual([
    0, 1, 2, 3,
  ]);
});

it('reports an incomplete stream if a terminal output page fails', async () => {
  const readWorkspaceProcessOutput = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      chunks: [{ seq: 0, stream: 'stdout', data: btoa('first') }],
      process: process('exited'),
    })
    .mockResolvedValueOnce({ ok: false, error: { code: 'not_ready', retryable: true } });
  const control = { readWorkspaceProcessOutput };
  await expect(
    frames(streamExec(control, credentials(Date.now() / 1000 + 30), pid))
  ).resolves.toEqual([
    { type: 'start', pid },
    { type: 'output', seq: 0, stream: 'stdout', data: btoa('first'), encoding: 'base64' },
    { type: 'exit', exitCode: null, error: 'stream_unavailable' },
  ]);
});

it.each(['access-token revocation', 'access-token expiry', 'PAT revocation'])(
  'closes an active NDJSON response after %s',
  async reason => {
    vi.useFakeTimers();
    try {
      const control = {
        readWorkspaceProcessOutput: vi.fn(async () => ({
          ok: true as const,
          chunks: [],
          process: process('running'),
        })),
      };
      const revalidate = vi.fn(async () => false);
      const activeFor = reason === 'access-token expiry' ? 1 : 30;
      const reading = frames(
        streamExec(control, credentials(Date.now() / 1000 + activeFor, revalidate), pid)
      );
      // Idle polling backs off to at most 2s, so expiry or the periodic revalidation check
      // lands on an idle poll within that window.
      await vi.advanceTimersByTimeAsync(activeFor === 1 ? 2_000 : 8_000);
      await expect(reading).resolves.toEqual([
        { type: 'start', pid },
        { type: 'exit', exitCode: null, error: 'unauthorized' },
      ]);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(logControlDiagnostic).toHaveBeenCalledWith(
        'cloud_agent_sandbox_v1_stream_terminated',
        { route: 'exec', reason: 'credential_revoked' },
        'warn'
      );
    } finally {
      vi.useRealTimers();
    }
  }
);

it('pages more output only after the client takes the previous frame', async () => {
  vi.useFakeTimers();
  try {
    const readWorkspaceProcessOutput = vi.fn(async ({ fromSeq }: { fromSeq: number }) => ({
      ok: true as const,
      chunks: [{ seq: fromSeq, stream: 'stdout' as const, data: btoa('page') }],
      process: process('running'),
    }));
    const control = { readWorkspaceProcessOutput };
    const response = streamExec(control, credentials(Date.now() / 1000 + 30), pid);
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    try {
      const first = await reader.read();
      expect(JSON.parse(new TextDecoder().decode(first.value)).type).toBe('start');
      // The client reads one frame. The producer may fill the one free slot and page once more,
      // then it waits instead of buffering the process output without bound.
      await vi.advanceTimersByTimeAsync(900);
      expect(readWorkspaceProcessOutput.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      await reader.cancel();
    }
  } finally {
    vi.useRealTimers();
  }
});

it('does not queue heartbeats while the client stream is full', async () => {
  vi.useFakeTimers();
  try {
    const control = {
      readWorkspaceProcessOutput: vi.fn(async ({ fromSeq }: { fromSeq: number }) => ({
        ok: true as const,
        chunks: [{ seq: fromSeq, stream: 'stdout' as const, data: btoa('page') }],
        process: process('running'),
      })),
    };
    const response = streamExec(control, credentials(Date.now() / 1000 + 60), pid);
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    // The start frame fills the one free slot, so a heartbeat that fired now would only grow
    // the buffer the producer is holding back.
    await vi.advanceTimersByTimeAsync(16_000);
    const first = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(first.value)).type).toBe('start');
    await vi.advanceTimersByTimeAsync(300);
    const second = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(second.value)).type).toBe('output');
    await reader.cancel();
  } finally {
    vi.useRealTimers();
  }
});

it('rechecks authorization after a capacity wait before sending retained output', async () => {
  vi.useFakeTimers();
  try {
    const control = {
      readWorkspaceProcessOutput: vi.fn(async () => ({
        ok: true as const,
        chunks: [
          { seq: 0, stream: 'stdout' as const, data: btoa('first') },
          { seq: 1, stream: 'stdout' as const, data: btoa('retained') },
        ],
        process: process('running'),
      })),
    };
    const revalidate = vi.fn(async () => false);
    // The page is read while the credential is valid; the client takes the first chunk and
    // resumes reading only after the credential has expired while the second is retained.
    const response = streamExec(control, credentials(Date.now() / 1000 + 5, revalidate), pid);
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    await vi.advanceTimersByTimeAsync(0);
    const first = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(first.value))).toEqual({ type: 'start', pid });
    await vi.advanceTimersByTimeAsync(4_960);
    const second = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(second.value))).toEqual({
      type: 'output',
      seq: 0,
      stream: 'stdout',
      data: btoa('first'),
      encoding: 'base64',
    });
    // Capacity polling has backed off to its 500ms cap; the next poll lands after expiry.
    await vi.advanceTimersByTimeAsync(400);
    const third = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(third.value))).toEqual({
      type: 'exit',
      exitCode: null,
      error: 'unauthorized',
    });
    expect(control.readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);
    expect(revalidate).toHaveBeenCalledTimes(1);
    await reader.cancel();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps streaming when the client resumes reading during a credential check', async () => {
  vi.useFakeTimers();
  try {
    const readWorkspaceProcessOutput = vi.fn(async () => ({
      ok: true as const,
      chunks: [{ seq: 0, stream: 'stdout' as const, data: btoa('page') }],
      process: process('running'),
    }));
    const startedAt = Date.now();
    let resolveRevalidate: ((value: boolean) => void) | undefined;
    const revalidate = vi.fn(() => {
      if (Date.now() - startedAt >= 30_000 && resolveRevalidate === undefined) {
        return new Promise<boolean>(resolve => {
          resolveRevalidate = resolve;
        });
      }
      return Promise.resolve(true);
    });
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 + 120, revalidate),
      pid
    );
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    try {
      await vi.advanceTimersByTimeAsync(31_000);
      const first = await reader.read();
      expect(JSON.parse(new TextDecoder().decode(first.value))).toEqual({ type: 'start', pid });
      expect(resolveRevalidate).toBeDefined();
      resolveRevalidate?.(true);
      await vi.advanceTimersByTimeAsync(0);
      const second = await reader.read();
      expect(JSON.parse(new TextDecoder().decode(second.value))).toEqual({
        type: 'output',
        seq: 0,
        stream: 'stdout',
        data: btoa('page'),
        encoding: 'base64',
      });
    } finally {
      await reader.cancel();
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { name: 'missing', result: null as SandboxProcessRecord | null },
  { name: 'lost', result: { ...process('running'), status: 'lost' as const } },
])('ends the stream when the process is $name', async ({ result }) => {
  const control = {
    readWorkspaceProcessOutput: vi.fn(async () => ({
      ok: true as const,
      chunks: [],
      process: result,
    })),
  };
  await expect(
    frames(streamExec(control, credentials(Date.now() / 1000 + 30), pid))
  ).resolves.toEqual([
    { type: 'start', pid },
    { type: 'exit', exitCode: null, error: 'stream_unavailable' },
  ]);
});

it('terminates a stream stalled without client reads after the capacity timeout', async () => {
  vi.useFakeTimers();
  try {
    const readWorkspaceProcessOutput = vi.fn(async ({ fromSeq }: { fromSeq: number }) => ({
      ok: true as const,
      chunks: [{ seq: fromSeq, stream: 'stdout' as const, data: btoa('page') }],
      process: process('running'),
    }));
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 + 120),
      pid
    );
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    try {
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });
      expect(await readStalledFrame(reader)).toEqual({
        type: 'exit',
        exitCode: null,
        error: 'stream_unavailable',
      });
      expect(await readStalledFrame(reader)).toBeNull();
      expect(readWorkspaceProcessOutput).not.toHaveBeenCalled();
    } finally {
      await reader.cancel();
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each(['revocation', 'expiry'])(
  'closes a stalled stream on credential %s without client reads',
  async reason => {
    vi.useFakeTimers();
    try {
      const readWorkspaceProcessOutput = vi.fn(async () => ({
        ok: true as const,
        chunks: [],
        process: process('running'),
      }));
      const revalidate = vi.fn(async () => false);
      const activeFor = reason === 'expiry' ? 1 : 120;
      const response = streamExec(
        { readWorkspaceProcessOutput },
        credentials(Date.now() / 1000 + activeFor, revalidate),
        pid
      );
      const reader = response.body?.getReader();
      if (reader === undefined) throw new Error('expected a stream body');
      try {
        // Capacity polling backs off to at most 500ms, so expiry or the periodic
        // revalidation check lands on a capacity poll within that window.
        await vi.advanceTimersByTimeAsync(activeFor === 1 ? 2_000 : 6_000);
        expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });
        expect(await readStalledFrame(reader)).toEqual({
          type: 'exit',
          exitCode: null,
          error: 'unauthorized',
        });
        expect(await readStalledFrame(reader)).toBeNull();
        expect(revalidate).toHaveBeenCalledTimes(1);
      } finally {
        await reader.cancel();
      }
    } finally {
      vi.useRealTimers();
    }
  }
);

it('does not page output until the client takes the start frame', async () => {
  vi.useFakeTimers();
  try {
    const readWorkspaceProcessOutput = vi.fn(async ({ fromSeq }: { fromSeq: number }) => ({
      ok: true as const,
      chunks: [{ seq: fromSeq, stream: 'stdout' as const, data: btoa('page') }],
      process: process('running'),
    }));
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 + 60),
      pid
    );
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(readWorkspaceProcessOutput).not.toHaveBeenCalled();
      const first = await reader.read();
      expect(JSON.parse(new TextDecoder().decode(first.value)).type).toBe('start');
      // The capped capacity poll resumes within 500ms of the client freeing the slot.
      await vi.advanceTimersByTimeAsync(300);
      expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);
    } finally {
      await reader.cancel();
    }
  } finally {
    vi.useRealTimers();
  }
});

it('drains active output pages continuously without a poll sleep', async () => {
  vi.useFakeTimers();
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
  try {
    const readWorkspaceProcessOutput = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        chunks: [{ seq: 0, stream: 'stdout', data: btoa('first') }],
        process: process('running'),
      })
      .mockResolvedValueOnce({
        ok: true,
        chunks: [{ seq: 1, stream: 'stdout', data: btoa('second') }],
        process: process('exited'),
      })
      .mockResolvedValueOnce({
        ok: true,
        chunks: [],
        process: process('exited'),
      });
    const control = { readWorkspaceProcessOutput };
    const reading = frames(streamExec(control, credentials(Date.now() / 1000 + 30), pid));
    await vi.advanceTimersByTimeAsync(1_000);
    const pollSleeps = setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 250);
    if (pollSleeps.length > 0) {
      // Let the mutated implementation finish so no work is left pending.
      await vi.advanceTimersByTimeAsync(1_000);
      await reading;
    }
    expect(pollSleeps).toHaveLength(0);
    await expect(reading).resolves.toEqual([
      { type: 'start', pid },
      { type: 'output', seq: 0, stream: 'stdout', data: btoa('first'), encoding: 'base64' },
      { type: 'output', seq: 1, stream: 'stdout', data: btoa('second'), encoding: 'base64' },
      { type: 'exit', exitCode: 0, timedOut: false },
    ]);
    expect(readWorkspaceProcessOutput.mock.calls.map(([input]) => input.fromSeq)).toEqual([
      0, 1, 2,
    ]);
  } finally {
    setTimeoutSpy.mockRestore();
    vi.useRealTimers();
  }
});

it('backs off idle polls up to the cap and resets to the minimum after progress', async () => {
  vi.useFakeTimers();
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
  try {
    let readCount = 0;
    let produceOnRead = -1;
    const readWorkspaceProcessOutput = vi.fn(async ({ fromSeq }: { fromSeq: number }) => {
      readCount += 1;
      if (readCount === produceOnRead) {
        return {
          ok: true as const,
          chunks: [{ seq: fromSeq, stream: 'stdout' as const, data: btoa('page') }],
          process: process('running'),
        };
      }
      return { ok: true as const, chunks: [], process: process('running') };
    });
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 + 120),
      pid
    );
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    try {
      expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });
      // Reads land at 0, 250, 750, and 1750ms, with idle delays growing to the 2000ms cap.
      await vi.advanceTimersByTimeAsync(1_750);
      expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(4);

      produceOnRead = 5;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await reader.read()).toMatchObject({ done: false });
      expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(5);

      // The progressing page frees the buffer and resets the next idle poll to the minimum.
      await vi.advanceTimersByTimeAsync(50);
      expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(6);

      const idleDelays = setTimeoutSpy.mock.calls
        .map(([, delay]) => delay)
        .filter(
          (delay): delay is number => typeof delay === 'number' && delay >= 250 && delay <= 2_000
        );
      expect(idleDelays).toEqual([250, 500, 1_000, 2_000, 250]);
    } finally {
      await reader.cancel();
    }
  } finally {
    setTimeoutSpy.mockRestore();
    vi.useRealTimers();
  }
});

it('bounds idle polling work over a long idle period', async () => {
  vi.useFakeTimers();
  try {
    const readWorkspaceProcessOutput = vi.fn(async () => ({
      ok: true as const,
      chunks: [],
      process: process('running'),
    }));
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(
        Date.now() / 1000 - 1,
        vi.fn(async () => true)
      ),
      pid
    );
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    try {
      expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(33);
    } finally {
      await reader.cancel();
    }
  } finally {
    vi.useRealTimers();
  }
});

it('backs off capacity polling up to the capped interval', async () => {
  vi.useFakeTimers();
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
  try {
    const readWorkspaceProcessOutput = vi.fn(async () => ({
      ok: true as const,
      chunks: [],
      process: process('running'),
    }));
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 + 120),
      pid
    );
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    try {
      await vi.advanceTimersByTimeAsync(3_000);
      const capacityDelays = setTimeoutSpy.mock.calls
        .map(([, delay]) => delay)
        .filter((delay): delay is number => typeof delay === 'number' && delay < 15_000);
      expect(capacityDelays).toEqual([50, 100, 200, 400, 500, 500, 500, 500, 500]);
      expect(readWorkspaceProcessOutput).not.toHaveBeenCalled();
    } finally {
      await reader.cancel();
    }
  } finally {
    setTimeoutSpy.mockRestore();
    vi.useRealTimers();
  }
});

it('stops idle polling at credential expiry instead of sleeping past it', async () => {
  vi.useFakeTimers();
  const readWorkspaceProcessOutput = vi.fn(async () => ({
    ok: true as const,
    chunks: [],
    process: process('running'),
  }));
  const revalidate = vi.fn(async () => false);
  try {
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 + 1, revalidate),
      pid
    );
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    try {
      expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });
      // Reads land at 0, 250, and 750ms; the next 1s backoff must shrink to the 250ms left
      // before expiry instead of overshooting the credential deadline.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await readStalledFrame(reader)).toEqual({
        type: 'exit',
        exitCode: null,
        error: 'unauthorized',
      });
      expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(3);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await reader.cancel();
    }
  } finally {
    vi.useRealTimers();
  }
});

it('times out a stalled backend read as stream_unavailable without leaking timers or late rejections', async () => {
  vi.useFakeTimers();
  const pending = stalledRead();
  const readWorkspaceProcessOutput = vi.fn(() => pending.promise);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 + 120),
      pid
    );
    reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });
    await vi.advanceTimersByTimeAsync(0);
    expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_000);

    expect(logControlDiagnostic).toHaveBeenCalledWith(
      'cloud_agent_sandbox_v1_stream_terminated',
      {
        route: 'exec',
        reason: 'stream_unavailable',
        errorName: 'ExecStreamError',
        errorCode: 'read_timeout',
      },
      'warn'
    );
    expect(vi.getTimerCount()).toBe(0);
    const remaining = await readFramesUntilDone(reader);
    expect(remaining.filter(frame => (frame as { type?: string }).type !== 'heartbeat')).toEqual([
      { type: 'exit', exitCode: null, error: 'stream_unavailable' },
    ]);
    reader = undefined;
  } finally {
    vi.useRealTimers();
    if (reader !== undefined) await reader.cancel().catch(() => undefined);
  }
  await expectNoUnhandledRejection(() => pending.reject(new Error('late backend read failure')));
  expect(logControlDiagnostic).toHaveBeenCalledTimes(1);
});

it('clears the heartbeat and pending read timer immediately when cancelled mid-read', async () => {
  vi.useFakeTimers();
  const pending = stalledRead();
  const readWorkspaceProcessOutput = vi.fn(() => pending.promise);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 + 120),
      pid
    );
    reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });
    await vi.advanceTimersByTimeAsync(0);
    expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await reader.cancel();
    reader = undefined;
    expect(vi.getTimerCount()).toBe(0);
    expect(logControlDiagnostic).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(logControlDiagnostic).not.toHaveBeenCalled();
    expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    if (reader !== undefined) await reader.cancel().catch(() => undefined);
  }
  await expectNoUnhandledRejection(() =>
    pending.reject(new Error('late backend read failure after cancel'))
  );
  expect(logControlDiagnostic).not.toHaveBeenCalled();
});

it('clears timers and stays silent when cancelled during a stalled revalidation', async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<boolean>();
  const readWorkspaceProcessOutput = vi.fn(async () => ({
    ok: true as const,
    chunks: [],
    process: process('running'),
  }));
  const revalidate = vi.fn(() => pending.promise);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 - 1, revalidate),
      pid
    );
    reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    expect(revalidate).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await reader.cancel();
    reader = undefined;
    expect(vi.getTimerCount()).toBe(0);
    expect(logControlDiagnostic).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(logControlDiagnostic).not.toHaveBeenCalled();
    expect(readWorkspaceProcessOutput).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    if (reader !== undefined) await reader.cancel().catch(() => undefined);
  }
  await expectNoUnhandledRejection(() =>
    pending.reject(new Error('late revalidation failure after cancel'))
  );
  expect(logControlDiagnostic).not.toHaveBeenCalled();
});

it('clears the capped idle poll timer immediately when cancelled', async () => {
  vi.useFakeTimers();
  const readWorkspaceProcessOutput = vi.fn(async () => ({
    ok: true as const,
    chunks: [],
    process: process('running'),
  }));
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 + 120),
      pid
    );
    reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });
    await vi.advanceTimersByTimeAsync(1_750);
    // Reads land at 0, 250, 750, and 1,750ms; the next idle delay is capped at 2s.
    expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await reader.cancel();
    reader = undefined;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(4);
    expect(logControlDiagnostic).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    if (reader !== undefined) await reader.cancel().catch(() => undefined);
  }
});

it('clears the idle poll timer and heartbeat immediately when cancelled', async () => {
  vi.useFakeTimers();
  const readWorkspaceProcessOutput = vi.fn(async () => ({
    ok: true as const,
    chunks: [],
    process: process('running'),
  }));
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 + 120),
      pid
    );
    reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });
    await vi.advanceTimersByTimeAsync(1);
    expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await reader.cancel();
    reader = undefined;
    expect(vi.getTimerCount()).toBe(0);
    expect(logControlDiagnostic).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);
    expect(logControlDiagnostic).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    if (reader !== undefined) await reader.cancel().catch(() => undefined);
  }
});

it('clears the capacity wait timer and heartbeat when cancelled before reading', async () => {
  vi.useFakeTimers();
  const readWorkspaceProcessOutput = vi.fn(async () => ({
    ok: true as const,
    chunks: [],
    process: process('running'),
  }));
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 + 120),
      pid
    );
    reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    await vi.advanceTimersByTimeAsync(60);
    expect(readWorkspaceProcessOutput).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await reader.cancel();
    reader = undefined;
    expect(vi.getTimerCount()).toBe(0);
    expect(logControlDiagnostic).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(31_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(logControlDiagnostic).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    if (reader !== undefined) await reader.cancel().catch(() => undefined);
  }
});

it.each([
  { name: '503 authentication_unavailable', error: () => authenticationUnavailable() },
  { name: 'transport error', error: () => new Error('revocation check unreachable') },
])(
  'classifies a revalidation $name as stream_unavailable instead of unauthorized',
  async ({ error }) => {
    vi.useFakeTimers();
    try {
      const readWorkspaceProcessOutput = vi.fn(async () => ({
        ok: true as const,
        chunks: [],
        process: process('running'),
      }));
      const revalidate = vi.fn(async () => {
        throw error();
      });
      const reading = frames(
        streamExec(
          { readWorkspaceProcessOutput },
          credentials(Date.now() / 1000 - 1, revalidate),
          pid
        )
      );
      await vi.advanceTimersByTimeAsync(0);
      await expect(reading).resolves.toEqual([
        { type: 'start', pid },
        { type: 'exit', exitCode: null, error: 'stream_unavailable' },
      ]);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(logControlDiagnostic).toHaveBeenCalledTimes(1);
      expect(logControlDiagnostic).toHaveBeenCalledWith(
        'cloud_agent_sandbox_v1_stream_terminated',
        { route: 'exec', reason: 'revalidation_unavailable' },
        'warn'
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }
);

it('times out a stalled revalidation as stream_unavailable without leaking timers', async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<boolean>();
  const readWorkspaceProcessOutput = vi.fn(async () => ({
    ok: true as const,
    chunks: [],
    process: process('running'),
  }));
  const revalidate = vi.fn(() => pending.promise);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 - 1, revalidate),
      pid
    );
    reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    expect(revalidate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(logControlDiagnostic).toHaveBeenCalledWith(
      'cloud_agent_sandbox_v1_stream_terminated',
      { route: 'exec', reason: 'revalidation_unavailable' },
      'warn'
    );
    expect(vi.getTimerCount()).toBe(0);
    expect(await readFramesUntilDone(reader)).toEqual([
      { type: 'start', pid },
      { type: 'exit', exitCode: null, error: 'stream_unavailable' },
    ]);
    reader = undefined;
  } finally {
    vi.useRealTimers();
    if (reader !== undefined) await reader.cancel().catch(() => undefined);
  }
  await expectNoUnhandledRejection(() => pending.reject(new Error('late revalidation failure')));
  expect(logControlDiagnostic).toHaveBeenCalledTimes(1);
});

it.each([
  {
    name: 'revocation',
    revalidate: async () => false,
    error: 'unauthorized',
    reason: 'credential_revoked',
  },
  {
    name: 'revalidation failure',
    revalidate: async () => {
      throw authenticationUnavailable();
    },
    error: 'stream_unavailable',
    reason: 'revalidation_unavailable',
  },
])(
  'stops a stalled read at credential expiry without emitting heartbeats ($name)',
  async ({ revalidate, error, reason }) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const pending = stalledRead();
    const readWorkspaceProcessOutput = vi.fn(() => pending.promise);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = streamExec(
        { readWorkspaceProcessOutput },
        credentials(Date.now() / 1000 + 15, vi.fn(revalidate)),
        pid
      );
      reader = response.body?.getReader();
      if (reader === undefined) throw new Error('expected a stream body');
      expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });
      await vi.advanceTimersByTimeAsync(50);
      expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);

      // Advance to the 15s heartbeat boundary, which is also the credential expiry deadline.
      await vi.advanceTimersByTimeAsync(14_950);
      await vi.advanceTimersByTimeAsync(0);

      expect(vi.getTimerCount()).toBe(0);
      expect(logControlDiagnostic).toHaveBeenCalledTimes(1);
      expect(logControlDiagnostic).toHaveBeenCalledWith(
        'cloud_agent_sandbox_v1_stream_terminated',
        { route: 'exec', reason },
        'warn'
      );
      expect(await readFramesUntilDone(reader)).toEqual([{ type: 'exit', exitCode: null, error }]);
      expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);
      reader = undefined;
    } finally {
      vi.useRealTimers();
      if (reader !== undefined) await reader.cancel().catch(() => undefined);
    }
    await expectNoUnhandledRejection(() => pending.reject(new Error('late backend read failure')));
    expect(logControlDiagnostic).toHaveBeenCalledTimes(1);
  }
);

it('suppresses heartbeats after expiry while revalidation is stalled', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  const pending = Promise.withResolvers<boolean>();
  const readWorkspaceProcessOutput = vi.fn(async () => ({
    ok: true as const,
    chunks: [],
    process: process('running'),
  }));
  const revalidate = vi.fn(() => pending.promise);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(Date.now() / 1000 + 14, revalidate),
      pid
    );
    reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });

    await vi.advanceTimersByTimeAsync(8_000);
    expect(revalidate).toHaveBeenCalledTimes(1);
    // The 15s heartbeat tick fires after the 14s credential expiry while revalidation is
    // still pending; it must not emit a heartbeat.
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(0);
    expect(logControlDiagnostic).toHaveBeenCalledTimes(1);
    expect(logControlDiagnostic).toHaveBeenCalledWith(
      'cloud_agent_sandbox_v1_stream_terminated',
      { route: 'exec', reason: 'revalidation_unavailable' },
      'warn'
    );
    expect(await readFramesUntilDone(reader)).toEqual([
      { type: 'exit', exitCode: null, error: 'stream_unavailable' },
    ]);
    expect(revalidate).toHaveBeenCalledTimes(1);
    reader = undefined;
  } finally {
    vi.useRealTimers();
    if (reader !== undefined) await reader.cancel().catch(() => undefined);
  }
  await expectNoUnhandledRejection(() => pending.reject(new Error('late revalidation failure')));
  expect(logControlDiagnostic).toHaveBeenCalledTimes(1);
});

it('rechecks credential expiry before a terminal drain iteration starts another read', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  const pending = stalledRead();
  const readWorkspaceProcessOutput = vi
    .fn()
    .mockImplementationOnce(() => pending.promise)
    .mockResolvedValue({ ok: true as const, chunks: [], process: process('exited') });
  const expiresAtMs = Date.now() + 9_020;
  const revalidate = vi.fn(async () => Date.now() < expiresAtMs);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(expiresAtMs / 1000, revalidate),
      pid
    );
    reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });
    await vi.advanceTimersByTimeAsync(50);
    expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(8_950);

    pending.resolve({
      ok: true,
      chunks: [{ seq: 0, stream: 'stdout', data: btoa('first') }],
      process: process('exited'),
    });
    await vi.advanceTimersByTimeAsync(0);
    const output = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(output.value))).toEqual({
      type: 'output',
      seq: 0,
      stream: 'stdout',
      data: btoa('first'),
      encoding: 'base64',
    });

    await vi.advanceTimersByTimeAsync(50);

    expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);
    expect(revalidate).toHaveBeenCalled();
    expect(await readFramesUntilDone(reader)).toEqual([
      { type: 'exit', exitCode: null, error: 'unauthorized' },
    ]);
    reader = undefined;
  } finally {
    vi.useRealTimers();
    if (reader !== undefined) await reader.cancel().catch(() => undefined);
  }
});

it('keeps reading after an expired credential revalidates successfully', async () => {
  vi.useFakeTimers();
  const base = 1_800_000_000_000;
  vi.setSystemTime(base);
  const expiresAtMs = base - 1_000;
  const pending = stalledRead();
  const readWorkspaceProcessOutput = vi
    .fn()
    .mockImplementationOnce(() => pending.promise)
    .mockResolvedValue({ ok: true as const, chunks: [], process: process('exited') });
  const revalidate = vi.fn(async () => true);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(expiresAtMs / 1000, revalidate),
      pid
    );
    reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    expect(await readStalledFrame(reader)).toEqual({ type: 'start', pid });
    await vi.advanceTimersByTimeAsync(50);
    expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);
    expect(revalidate).toHaveBeenCalled();

    pending.resolve({
      ok: true,
      chunks: [{ seq: 0, stream: 'stdout', data: btoa('after-revalidation') }],
      process: process('exited'),
    });
    await vi.advanceTimersByTimeAsync(0);
    const output = await reader.read();
    expect(output.done).toBe(false);
    expect(JSON.parse(new TextDecoder().decode(output.value))).toEqual({
      type: 'output',
      seq: 0,
      stream: 'stdout',
      data: btoa('after-revalidation'),
      encoding: 'base64',
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(await readFramesUntilDone(reader)).toEqual([
      { type: 'exit', exitCode: 0, timedOut: false },
    ]);
    reader = undefined;
  } finally {
    vi.useRealTimers();
    if (reader !== undefined) await reader.cancel().catch(() => undefined);
  }
});

it('bounds the read timeout before expiry even if the clock moves while sampling it', async () => {
  vi.useFakeTimers();
  const base = 1_800_000_000_000;
  vi.setSystemTime(base);
  const expiresAtMs = base + 450;
  // Advance the clock on each sample so the guard sees a pre-expiry time and a second
  // sample would land past expiry, exercising the expiry-to-deadline handoff.
  let samples = 0;
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => base + samples++ * 100);
  const pending = stalledRead();
  const readWorkspaceProcessOutput = vi.fn(() => pending.promise);
  const revalidate = vi.fn(async () => false);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = streamExec(
      { readWorkspaceProcessOutput },
      credentials(expiresAtMs / 1000, revalidate),
      pid
    );
    reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    const first = await reader.read();
    if (first.done) throw new Error('expected a start frame');
    expect(JSON.parse(new TextDecoder().decode(first.value))).toEqual({ type: 'start', pid });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(readWorkspaceProcessOutput).toHaveBeenCalledTimes(1);

    let next: ReadableStreamReadResult<Uint8Array> | undefined;
    void reader.read().then(result => {
      next = result;
    });
    // The read must stop at the credential expiry (under 100ms), not run to the 30s cap.
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(0);

    expect(next).toBeDefined();
    if (next === undefined || next.done) throw new Error('expected an exit frame');
    expect(JSON.parse(new TextDecoder().decode(next.value))).toEqual({
      type: 'exit',
      exitCode: null,
      error: 'unauthorized',
    });
    expect(revalidate).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(await readFramesUntilDone(reader)).toEqual([]);
    reader = undefined;
  } finally {
    nowSpy.mockRestore();
    vi.useRealTimers();
    if (reader !== undefined) await reader.cancel().catch(() => undefined);
  }
});
