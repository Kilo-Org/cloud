import { expect, it, vi } from 'vitest';
import type { SandboxProcessRecord } from '../control-plane/sandbox/sandbox-processes.js';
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

it('decodes each output chunk once and emits the exit tail before the exit frame', async () => {
  const readWorkspaceProcessOutput = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      chunks: [{ seq: 0, stream: 'stdout', data: btoa('first') }],
    })
    .mockResolvedValueOnce({
      ok: true,
      chunks: [{ seq: 1, stream: 'stderr', data: btoa('tail') }],
    })
    .mockResolvedValueOnce({
      ok: true,
      chunks: [{ seq: 2, stream: 'stdout', data: btoa('last') }],
    })
    .mockResolvedValueOnce({ ok: true, chunks: [] });
  const control = {
    readWorkspaceProcessOutput,
    getWorkspaceProcess: vi.fn(async () => process('exited')),
  };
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
    })
    .mockResolvedValueOnce({ ok: false, error: { code: 'not_ready', retryable: true } });
  const control = {
    readWorkspaceProcessOutput,
    getWorkspaceProcess: vi.fn(async () => process('exited')),
  };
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
        readWorkspaceProcessOutput: vi.fn(async () => ({ ok: true as const, chunks: [] })),
        getWorkspaceProcess: vi.fn(async () => process('running')),
      };
      const revalidate = vi.fn(async () => false);
      const activeFor = reason === 'access-token expiry' ? 1 : 30;
      const reading = frames(
        streamExec(control, credentials(Date.now() / 1000 + activeFor, revalidate), pid)
      );
      await vi.advanceTimersByTimeAsync(activeFor === 1 ? 1_000 : 5_000);
      await expect(reading).resolves.toEqual([
        { type: 'start', pid },
        { type: 'exit', exitCode: null, error: 'unauthorized' },
      ]);
      expect(revalidate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  }
);

it('pages more output only after the client takes the previous frame', async () => {
  const readWorkspaceProcessOutput = vi.fn(async ({ fromSeq }: { fromSeq: number }) => ({
    ok: true as const,
    chunks: [{ seq: fromSeq, stream: 'stdout' as const, data: btoa('page') }],
  }));
  const control = {
    readWorkspaceProcessOutput,
    getWorkspaceProcess: vi.fn(async () => process('running')),
  };
  const response = streamExec(control, credentials(Date.now() / 1000 + 30), pid);
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('expected a stream body');
  try {
    const first = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(first.value)).type).toBe('start');
    // The client reads one frame. The producer may fill the one free slot and page once more,
    // then it waits instead of buffering the process output without bound.
    await new Promise(resolve => setTimeout(resolve, 900));
    expect(readWorkspaceProcessOutput.mock.calls.length).toBeLessThanOrEqual(2);
  } finally {
    await reader.cancel();
  }
});

it('does not queue heartbeats while the client stream is full', async () => {
  vi.useFakeTimers();
  try {
    const control = {
      readWorkspaceProcessOutput: vi.fn(async ({ fromSeq }: { fromSeq: number }) => ({
        ok: true as const,
        chunks: [{ seq: fromSeq, stream: 'stdout' as const, data: btoa('page') }],
      })),
      getWorkspaceProcess: vi.fn(async () => process('running')),
    };
    const response = streamExec(control, credentials(Date.now() / 1000 + 60), pid);
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    // The start frame fills the one free slot, so a heartbeat that fired now would only grow
    // the buffer the producer is holding back.
    await vi.advanceTimersByTimeAsync(16_000);
    const first = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(first.value)).type).toBe('start');
    await vi.advanceTimersByTimeAsync(100);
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
      readWorkspaceProcessOutput: vi.fn(async ({ fromSeq }: { fromSeq: number }) => ({
        ok: true as const,
        chunks: [{ seq: fromSeq, stream: 'stdout' as const, data: btoa('retained') }],
      })),
      getWorkspaceProcess: vi.fn(async () => process('running')),
    };
    const revalidate = vi.fn(async () => false);
    // The page is read while the credential is valid; the client takes it only after expiry.
    const response = streamExec(control, credentials(Date.now() / 1000 + 5, revalidate), pid);
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('expected a stream body');
    await vi.advanceTimersByTimeAsync(6_000);
    const first = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(first.value)).type).toBe('start');
    await vi.advanceTimersByTimeAsync(100);
    const second = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(second.value))).toEqual({
      type: 'exit',
      exitCode: null,
      error: 'unauthorized',
    });
    await reader.cancel();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { name: 'missing', result: null as SandboxProcessRecord | null },
  { name: 'lost', result: { ...process('running'), status: 'lost' as const } },
])('ends the stream when the process is $name', async ({ result }) => {
  const control = {
    readWorkspaceProcessOutput: vi.fn(async () => ({ ok: true as const, chunks: [] })),
    getWorkspaceProcess: vi.fn(async () => result),
  };
  await expect(
    frames(streamExec(control, credentials(Date.now() / 1000 + 30), pid))
  ).resolves.toEqual([
    { type: 'start', pid },
    { type: 'exit', exitCode: null, error: 'stream_unavailable' },
  ]);
});
