import { routes } from './endpoints.js';
import {
  SandboxError,
  invalidResponse,
  parseResponse,
  pollInterval,
  readJson,
  validateInput,
  within,
  type Operation,
  type Transport,
} from './transport.js';
import {
  execFrame,
  input,
  wire,
  type ExecOptions,
  type ExecResult,
  type OutputGap,
  type ProcessChunk,
  type ProcessExit,
  type ProcessInfo,
  type ProcessInput,
  type ProcessSignal,
  type RequestOptions,
  type WaitOptions,
  type WriteOptions,
} from './types.js';

const ndjson = 'application/x-ndjson';
const maxOutputBytes = 1024 * 1024;
const maxLineLength = 2 * maxOutputBytes;
const maxGaps = 100;

export function processCollection(
  transport: Transport,
  sandboxId: string,
  ready: <T>(op: Operation, action: () => Promise<T>) => Promise<T>
) {
  const params = { sandboxId };
  return {
    create(body: ProcessInput, options: WriteOptions = {}) {
      const json = validateInput(input.process, body);
      const idempotencyKey = options.idempotencyKey ?? globalThis.crypto.randomUUID();
      return within(options, op =>
        ready(op, () =>
          transport.json(op, routes.processCreate, wire.processStart, {
            params,
            json,
            idempotencyKey,
          })
        )
      );
    },
    list(options: RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.processes, wire.processList, { params })
      );
    },
    get(pid: string, options: RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.process, wire.process, { params: { ...params, pid } })
      );
    },
    output(pid: string, from = 0, options: RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.processOutput, wire.processOutput, {
          params: { ...params, pid },
          query: { from },
        })
      );
    },
    signal(pid: string, signal: ProcessSignal = 'TERM', options: RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.processSignal, wire.signal, {
          params: { ...params, pid },
          json: validateInput(input.processSignal, { signal }),
          acceptsDeferred: true,
        })
      );
    },
  };
}

export type ProcessCollection = ReturnType<typeof processCollection>;

function isTerminal(info: ProcessInfo): boolean {
  return info.status === 'exited' || info.status === 'lost';
}

export function processHandle(
  transport: Transport,
  sandboxId: string,
  processes: ProcessCollection,
  pid: string
) {
  return {
    pid,
    refresh: (options?: RequestOptions) => processes.get(pid, options),
    kill: (signal?: ProcessSignal, options?: RequestOptions) =>
      processes.signal(pid, signal, options),
    output: (from?: number, options?: RequestOptions) => processes.output(pid, from, options),
    wait(options: WaitOptions = {}) {
      return within(
        options,
        async op => {
          const interval = pollInterval(options.pollIntervalMs);
          for (;;) {
            const info = await transport.json(op, routes.process, wire.process, {
              params: { sandboxId, pid },
            });
            if (isTerminal(info)) return info;
            await op.sleep(interval);
          }
        },
        360_000
      );
    },
  };
}

export type Process = ReturnType<typeof processHandle>;

function outputAccumulator(onOutput: ExecOptions['onOutput']) {
  let next = 0;
  let truncated = false;
  const outputGaps: OutputGap[] = [];
  const channels = {
    stdout: { buffer: new TextDecoder(), live: new TextDecoder(), text: '', bytes: 0 },
    stderr: { buffer: new TextDecoder(), live: new TextDecoder(), text: '', bytes: 0 },
  };
  const streams = ['stdout', 'stderr'] as const;

  async function gap(record: OutputGap) {
    if (record.toSeq < next) return;
    if (outputGaps.length < maxGaps) {
      outputGaps.push({
        fromSeq: next,
        toSeq: record.toSeq,
        reason: record.reason,
      });
    }
    next = record.toSeq + 1;
    truncated = true;
    for (const stream of streams) {
      const channel = channels[stream];
      channel.text += channel.buffer.decode();
      const pending = channel.live.decode();
      if (pending) await onOutput?.(stream, pending);
    }
  }

  async function chunk(record: ProcessChunk) {
    if (record.seq < next) return;
    if (record.seq > next) {
      await gap({ fromSeq: next, toSeq: record.seq - 1, reason: 'missing_output' });
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = Uint8Array.from(atob(record.data), char => char.charCodeAt(0));
    } catch {
      throw invalidResponse('The sandbox API returned invalid process output.');
    }
    next = record.seq + 1;
    const channel = channels[record.stream];
    const kept = bytes.subarray(0, maxOutputBytes - channel.bytes);
    if (kept.length) {
      channel.bytes += kept.length;
      channel.text += channel.buffer.decode(kept, { stream: true });
    }
    if (kept.length !== bytes.length) truncated = true;
    if (onOutput) {
      const text = channel.live.decode(bytes, { stream: true });
      if (text) await onOutput(record.stream, text);
    }
  }

  async function result(pid: string, exit: ProcessExit): Promise<ExecResult> {
    for (const stream of streams) {
      const channel = channels[stream];
      channel.text += channel.buffer.decode();
      const pending = channel.live.decode();
      if (pending) await onOutput?.(stream, pending);
    }
    return {
      pid,
      exitCode: exit.exitCode,
      signal: exit.signal ?? null,
      timedOut: exit.timedOut ?? false,
      stdout: channels.stdout.text,
      stderr: channels.stderr.text,
      truncated,
      outputGaps,
    };
  }

  return { next: () => next, gap, chunk, result };
}

type Frame = typeof execFrame._output;

function parseFrame(line: string): Frame {
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    throw invalidResponse('The sandbox API returned an invalid NDJSON frame.');
  }
  return parseResponse(execFrame, data);
}

async function streamFrames(
  op: Operation,
  response: Response,
  consume: (frame: Frame) => Promise<ProcessExit | undefined>
): Promise<ProcessExit | undefined> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let line = '';
  try {
    for (;;) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try {
        read = await op.run(() => reader.read());
      } catch {
        op.signal.throwIfAborted();
        return;
      }
      if (read.done) {
        // A disconnected stream may leave an incomplete frame. Only newline-terminated frames count.
        return;
      }
      const lines = (line + decoder.decode(read.value, { stream: true })).split('\n');
      line = lines.pop() ?? '';
      if (line.length > maxLineLength)
        throw invalidResponse('The process output frame is too large.');
      for (const frame of lines) {
        if (frame.length > maxLineLength)
          throw invalidResponse('The process output frame is too large.');
        if (!frame.trim()) continue;
        const parsed = parseFrame(frame);
        const exit = await op.run(() => consume(parsed));
        if (exit) return exit;
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function terminalOrRecover(exit: ProcessExit | undefined): ProcessExit | undefined {
  if (exit?.error === 'stream_unavailable') return undefined;
  if (exit?.error === 'unauthorized') {
    throw new SandboxError(
      'The process stream credential is no longer valid.',
      'Unauthorized',
      'unauthorized',
      401
    );
  }
  if (exit?.error || exit?.startFailed) {
    throw new SandboxError(
      'The sandbox command did not start or complete.',
      'Unavailable',
      'process_failed'
    );
  }
  if (exit?.exitCode === null && !exit.signal && !exit.timedOut) {
    throw new SandboxError(
      'The process has no terminal result.',
      'Unavailable',
      'exec_result_missing'
    );
  }
  return exit;
}

export function execute(
  transport: Transport,
  sandboxId: string,
  argv: string[],
  options: ExecOptions,
  ready: <T>(op: Operation, action: () => Promise<T>) => Promise<T>
): Promise<ExecResult> {
  const body = validateInput(input.command, { ...options, argv });
  const idempotencyKey = options.idempotencyKey ?? globalThis.crypto.randomUUID();
  const interval = pollInterval(options.pollIntervalMs);
  return within(
    options,
    async op => {
      const result = outputAccumulator(options.onOutput);
      let pid: string | undefined;
      async function consume(frame: Frame): Promise<ProcessExit | undefined> {
        switch (frame.type) {
          case 'start':
            if (pid !== undefined && pid !== frame.pid)
              throw invalidResponse('The process ID changed during recovery.');
            pid = frame.pid;
            break;
          case 'heartbeat':
            break;
          default:
            if (pid === undefined) throw invalidResponse('The process stream has no start frame.');
            if (frame.type === 'exit') return frame;
            if (frame.type === 'output') await result.chunk(frame);
            else await result.gap(frame);
        }
      }

      // Replay the admission receipt with the same key if the connection drops before the start frame.
      for (let attempt = 0; pid === undefined && attempt < 3; attempt++) {
        const response = await ready(op, () =>
          transport.request(op, routes.exec, {
            params: { sandboxId },
            json: body,
            idempotencyKey,
            accept: ndjson,
          })
        );
        if (!response.headers.get('content-type')?.includes(ndjson)) {
          void response.body?.cancel().catch(() => undefined);
          throw invalidResponse('The sandbox API did not return a process stream.');
        }
        const exit = terminalOrRecover(await streamFrames(op, response, consume));
        const admittedPid = pid;
        if (exit && admittedPid !== undefined)
          return op.run(() => result.result(admittedPid, exit));
        if (pid === undefined) await op.sleep(interval);
      }
      if (pid === undefined) {
        throw new SandboxError(
          'The process stream ended before it returned a process ID.',
          'Unavailable',
          'exec_result_missing',
          null,
          true
        );
      }

      // The draft output endpoint supports JSON pages. A streaming output endpoint can also resume
      // directly and provide the terminal frame.
      const processId = pid;
      const params = { sandboxId, pid: processId };
      let terminal: ProcessExit | undefined;
      for (;;) {
        const response = await transport.request(op, routes.processOutput, {
          params,
          query: { from: result.next() },
          accept: `${ndjson}, application/json`,
        });
        if (response.headers.get('content-type')?.includes(ndjson)) {
          const exit = terminalOrRecover(await streamFrames(op, response, consume));
          if (exit) return op.run(() => result.result(processId, exit));
          await op.sleep(interval);
          continue;
        }
        const page = await readJson(op, response, wire.processOutput);
        const previous = result.next();
        for (const chunk of page.chunks) await op.run(() => result.chunk(chunk));

        if (terminal) {
          const final = terminal;
          if (result.next() === previous) return op.run(() => result.result(processId, final));
          continue; // Drain output published before the terminal state.
        }
        const info = await transport.json(op, routes.process, wire.process, { params });
        if (isTerminal(info)) {
          if (info.pid !== processId || info.status === 'lost') {
            throw new SandboxError(
              'The process result is unavailable.',
              'Unavailable',
              'exec_result_missing'
            );
          }
          terminal = terminalOrRecover({
            type: 'exit',
            exitCode: info.exitCode,
            signal: info.signal,
            timedOut: info.timedOut,
          });
        } else if (page.chunks.length === 0 || result.next() === previous) {
          await op.sleep(interval);
        }
      }
    },
    (body.timeoutSeconds ?? 300) * 1_000 + 120_000
  );
}
