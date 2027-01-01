import { routes } from './endpoints.js';
import { SANDBOX_PROCESS_TERMINAL_STATES } from './sandbox-contracts.js';
import {
  SandboxError,
  childOperation,
  invalidResponse,
  parseResponse,
  pollInterval,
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
const maxEncodedChunkLength = 4 * Math.ceil(maxOutputBytes / 3);

export function processCollection(
  transport: Transport,
  sandboxId: string,
  ready: <T>(op: Operation, action: () => Promise<T>) => Promise<T>
) {
  const params = { sandboxId };
  return {
    async create(body: ProcessInput, options: WriteOptions = {}) {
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
  return (SANDBOX_PROCESS_TERMINAL_STATES as readonly string[]).includes(info.status);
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

const emptyBytes = new Uint8Array(0);

function base64DecodedLength(data: string): number {
  let length = 0;
  let padding = 0;
  for (let index = 0; index < data.length; index++) {
    const code = data.charCodeAt(index);
    if (code === 9 || code === 10 || code === 12 || code === 13 || code === 32) continue;
    if (code === 61) {
      padding++;
      if (padding > 2) throw new Error('Invalid base64 input.');
      continue;
    }
    if (padding > 0) throw new Error('Invalid base64 input.');
    const valid =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47;
    if (!valid) throw new Error('Invalid base64 input.');
    length++;
  }
  if (padding > 0) {
    if ((length + padding) % 4 !== 0) throw new Error('Invalid base64 input.');
  } else if (length % 4 === 1) {
    throw new Error('Invalid base64 input.');
  }
  return Math.floor((length * 3) / 4);
}

function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (value: string) => Uint8Array })
    .fromBase64;
  if (fromBase64) return fromBase64.call(Uint8Array, data) as Uint8Array<ArrayBuffer>;
  if (typeof Buffer !== 'undefined') {
    base64DecodedLength(data);
    // Copy into a standalone array so the result does not retain Node's shared Buffer pool.
    return new Uint8Array(Buffer.from(data, 'base64'));
  }
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function trailingIncompleteLength(window: Uint8Array): number {
  let lead = window.length - 1;
  let continuations = 0;
  while (lead >= 0 && continuations < 3 && (window[lead] & 0xc0) === 0x80) {
    continuations++;
    lead--;
  }
  if (lead < 0) return 0;
  const first = window[lead];
  let expected: number;
  if (first >= 0xc2 && first <= 0xdf) expected = 2;
  else if (first >= 0xe0 && first <= 0xef) expected = 3;
  else if (first >= 0xf0 && first <= 0xf4) expected = 4;
  else return 0;
  const present = window.length - lead;
  if (present >= expected) return 0;
  if (present > 1) {
    const second = window[lead + 1];
    if (first === 0xe0 && second < 0xa0) return 0;
    if (first === 0xed && second > 0x9f) return 0;
    if (first === 0xf0 && second < 0x90) return 0;
    if (first === 0xf4 && second > 0x8f) return 0;
  }
  return present;
}

function outputAccumulator(onOutput: ExecOptions['onOutput']) {
  let next = 0;
  let truncated = false;
  const outputGaps: OutputGap[] = [];
  const channels = {
    stdout: {
      buffer: new TextDecoder(),
      live: undefined as TextDecoder | undefined,
      text: '',
      bytes: 0,
      tail: emptyBytes,
    },
    stderr: {
      buffer: new TextDecoder(),
      live: undefined as TextDecoder | undefined,
      text: '',
      bytes: 0,
      tail: emptyBytes,
    },
  };
  const streams = ['stdout', 'stderr'] as const;

  async function flush(stream: (typeof streams)[number]) {
    const channel = channels[stream];
    const text = channel.buffer.decode();
    channel.text += text;
    if (channel.live) {
      const pending = channel.live.decode();
      if (pending) await onOutput?.(stream, pending);
      channel.live = undefined;
    } else if (text) {
      await onOutput?.(stream, text);
    }
    channel.tail = emptyBytes;
  }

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
    for (const stream of streams) await flush(stream);
  }

  function trackTail(
    channel: (typeof channels)['stdout'] | (typeof channels)['stderr'],
    bytes: Uint8Array
  ) {
    if (!bytes.length) return;
    let window: Uint8Array;
    if (bytes.length >= 3) {
      window = bytes.subarray(bytes.length - 3);
    } else {
      window = new Uint8Array(channel.tail.length + bytes.length);
      window.set(channel.tail);
      window.set(bytes, channel.tail.length);
      if (window.length > 3) window = window.subarray(window.length - 3);
    }
    const pending = trailingIncompleteLength(window);
    channel.tail = pending ? window.slice(window.length - pending) : emptyBytes;
  }

  async function chunk(record: ProcessChunk) {
    if (record.seq < next) return;
    if (record.seq > next) {
      await gap({ fromSeq: next, toSeq: record.seq - 1, reason: 'missing_output' });
    }
    if (record.data.length > maxEncodedChunkLength) {
      throw invalidResponse('The process output chunk is too large.');
    }
    const channel = channels[record.stream];
    if (!onOutput && channel.bytes >= maxOutputBytes) {
      let decodedLength: number;
      try {
        decodedLength = base64DecodedLength(record.data);
      } catch {
        throw invalidResponse('The sandbox API returned invalid process output.');
      }
      next = record.seq + 1;
      if (decodedLength > 0) truncated = true;
      return;
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = decodeBase64(record.data);
    } catch {
      throw invalidResponse('The sandbox API returned invalid process output.');
    }
    next = record.seq + 1;
    if (!bytes.length) return;
    const kept = bytes.subarray(0, maxOutputBytes - channel.bytes);
    if (kept.length !== bytes.length) truncated = true;
    if (kept.length) {
      channel.bytes += kept.length;
      const text = channel.buffer.decode(kept, { stream: true });
      channel.text += text;
      if (!channel.live && kept.length === bytes.length) {
        if (text) await onOutput?.(record.stream, text);
        if (onOutput) trackTail(channel, bytes);
        return;
      }
    }
    if (!onOutput) return;
    if (!channel.live) {
      channel.live = new TextDecoder();
      let seed = bytes;
      if (channel.tail.length) {
        seed = new Uint8Array(channel.tail.length + bytes.length);
        seed.set(channel.tail);
        seed.set(bytes, channel.tail.length);
      }
      channel.tail = emptyBytes;
      const text = channel.live.decode(seed, { stream: true });
      if (text) await onOutput(record.stream, text);
      return;
    }
    const text = channel.live.decode(bytes, { stream: true });
    if (text) await onOutput(record.stream, text);
  }

  async function result(pid: string, exit: ProcessExit): Promise<ExecResult> {
    for (const stream of streams) await flush(stream);
    return {
      pid,
      exitCode: exit.exitCode,
      signal: exit.signal ?? null,
      timedOut: exit.timedOut ?? null,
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
  let parts: string[] = [];
  let length = 0;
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
      const text = decoder.decode(read.value, { stream: true });
      let start = 0;
      for (;;) {
        const newline = text.indexOf('\n', start);
        if (newline === -1) break;
        const segment = text.slice(start, newline);
        if (length + segment.length > maxLineLength)
          throw invalidResponse('The process output frame is too large.');
        let frame: string;
        if (parts.length) {
          parts.push(segment);
          frame = parts.join('');
          parts = [];
          length = 0;
        } else {
          frame = segment;
        }
        start = newline + 1;
        if (!frame.trim()) continue;
        const parsed = parseFrame(frame);
        const exit = await op.run(() => consume(parsed));
        if (exit) return exit;
      }
      if (start < text.length) {
        const rest = text.slice(start);
        length += rest.length;
        if (length > maxLineLength) throw invalidResponse('The process output frame is too large.');
        parts.push(rest);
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

export async function execute(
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
        if (pid === undefined && attempt < 2) await op.sleep(interval);
      }
      if (pid === undefined) {
        throw new SandboxError(
          'The process stream ended before it returned a process ID.',
          'Unavailable',
          'exec_result_missing'
        );
      }

      const processId = pid;
      const params = { sandboxId, pid: processId };
      async function outputPage(from: number) {
        const page = await transport.json(op, routes.processOutput, wire.processOutput, {
          params,
          query: { from },
        });
        for (const chunk of page.chunks) await op.run(() => result.chunk(chunk));
      }
      async function pollRecovery(from: number) {
        const poll = childOperation(op);
        try {
          return await Promise.all([
            transport.json(poll, routes.processOutput, wire.processOutput, {
              params,
              query: { from },
            }),
            transport.json(poll, routes.process, wire.process, { params }),
          ]);
        } finally {
          poll.dispose();
        }
      }
      let terminal: ProcessExit | undefined;
      for (;;) {
        if (terminal) {
          const final = terminal;
          // Drain output published before the terminal state.
          for (;;) {
            const previous = result.next();
            await outputPage(previous);
            if (result.next() === previous) return op.run(() => result.result(processId, final));
          }
        }
        const previous = result.next();
        const [page, info] = await pollRecovery(previous);
        for (const chunk of page.chunks) await op.run(() => result.chunk(chunk));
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
          });
          continue;
        }
        if (result.next() === previous) {
          await op.sleep(interval);
          continue;
        }
        // Drain advancing output pages without redundant process status checks.
        for (;;) {
          const nextFrom = result.next();
          await outputPage(nextFrom);
          if (result.next() === nextFrom) break;
        }
      }
    },
    (body.timeoutSeconds ?? 300) * 1_000 + 120_000
  );
}
