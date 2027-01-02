import { spawn, type ChildProcess } from 'node:child_process';

export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
export const DEFAULT_RESTART_TIMEOUT_MS = 30_000;
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;

export interface CommandOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class CommandTimeoutError extends Error {
  readonly command: string;
  readonly timeoutMs: number;

  constructor(command: string, timeoutMs: number) {
    super(`Command ${command} timed out after ${timeoutMs}ms`);
    this.name = 'CommandTimeoutError';
    this.command = command;
    this.timeoutMs = timeoutMs;
  }
}

export function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

export function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError(signal);
}

function killCommandProcess(child: ChildProcess) {
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Fall back to killing the direct child below.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // The child may already have exited.
  }
}

export function assertValidCommandTimeout(timeoutMs: number) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Command timeout must be a positive finite number');
  }
}

export function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions = {}
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  try {
    assertValidCommandTimeout(timeoutMs);
  } catch (error) {
    return Promise.reject(error);
  }
  const { signal } = options;
  if (signal?.aborted) return Promise.reject(abortError(signal));

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let settled = false;
    let stdout = '';
    let stdoutBytes = 0;
    const timer = setTimeout(() => {
      const error = new CommandTimeoutError(command, timeoutMs);
      terminate();
      settle(() => reject(error));
    }, timeoutMs);

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const destroyStreams = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const terminate = () => {
      killCommandProcess(child);
      destroyStreams();
      child.unref();
    };
    const onAbort = () => {
      if (!signal) return;
      const reason = abortError(signal);
      terminate();
      settle(() => reject(reason));
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_COMMAND_OUTPUT_BYTES) return;
      const remaining = MAX_COMMAND_OUTPUT_BYTES - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdout += slice.toString('utf8');
      stdoutBytes += slice.length;
    });
    child.stderr?.on('data', () => {});
    child.on('error', error => {
      settle(() => reject(error));
    });
    child.on('close', (code, closeSignal) => {
      if (settled) return;
      destroyStreams();
      if (code === 0) {
        settle(() => resolve(stdout));
        return;
      }
      const detail = closeSignal ? `signal ${closeSignal}` : `code ${code ?? 'unknown'}`;
      settle(() => reject(new Error(`Command ${command} exited with ${detail}`)));
    });

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function restartProxyService(options: CommandOptions = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS;
  throwIfAborted(options.signal);
  assertValidCommandTimeout(timeoutMs);
  await runCommand('systemctl', ['restart', 'kilo-proxy.service'], {
    timeoutMs,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
}
