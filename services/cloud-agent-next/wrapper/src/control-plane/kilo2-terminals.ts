import { z } from 'zod';
import { kiloServerHeaders, type KiloServer } from '../kilo-server-auth.js';
import {
  emitControlDiagnostic,
  terminalFailureFieldsSchema,
  type ControlDiagnosticReporter,
  type TerminalFailureCode,
} from '../../../src/shared/control-diagnostics.js';
import { terminalPtyStatusSchema } from '../../../src/shared/sandbox-control-protocol.js';
import type { HarnessTerminal, HarnessTerminals } from './harness.js';
import { Kilo2HttpError, type Kilo2Api } from './kilo2-api.js';
import { mapWithConcurrency } from '../utils.js';

const MAX_SESSION_TERMINALS = 64;
export const TERMINAL_CLEANUP_CONCURRENCY = 4;
type TrackedTerminal = Pick<HarnessTerminal, 'cwd' | 'status'>;

/** The size-prefixed input frames of OpenCode's persistent PTY protocol. */
const PERSISTENT_PTY_INPUT_PROTOCOL = '1';

const terminalSizeSchema = z.object({
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
});

const persistentPtySchema = z.object({
  id: z.string(),
  title: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  status: terminalPtyStatusSchema,
  pid: z.number(),
  sessionID: z.string(),
  size: terminalSizeSchema,
  output: z.object({ head: z.number().int().nonnegative(), tail: z.number().int().nonnegative() }),
});

const snapshotSchema = z.object({
  info: persistentPtySchema,
  checkpoint: z.string(),
});

/**
 * The first message the browser receives on every connection: the screen at
 * `size`, encoded as base64 terminal output. The socket then streams output
 * from where the snapshot ends.
 */
export type PersistentPtySnapshotMessage = {
  type: 'snapshot';
  size: z.infer<typeof terminalSizeSchema>;
  checkpoint: string;
};

const persistentPtyPath = (id: string) =>
  `/api/experimental/persistent-pty/${encodeURIComponent(id)}`;

const sessionTerminalsPath = (sessionId: string) =>
  `/api/experimental/session/${encodeURIComponent(sessionId)}/terminal`;

function toHarnessTerminal(pty: z.infer<typeof persistentPtySchema>): HarnessTerminal {
  return {
    id: pty.id,
    title: pty.title,
    command: pty.command,
    args: pty.args,
    cwd: pty.cwd,
    status: pty.status,
    pid: pty.pid,
  };
}

/**
 * Kilo v2 terminals on the persistent PTY service, which keeps each screen in
 * libghostty-vt so that a new connection restores it from a snapshot.
 */
export function createKilo2Terminals(options: {
  api: Kilo2Api;
  server: KiloServer;
  listSessionIds: (directory: string, signal?: AbortSignal) => Promise<string[]>;
  onDiagnostic?: ControlDiagnosticReporter;
}) {
  const { api } = options;
  // A persistent PTY belongs to a session, not a directory, so the idle probe
  // reads the terminals this runtime created.
  const created = new Map<string, TrackedTerminal>();

  function updatePtyStatus(
    id: string,
    tracked: TrackedTerminal,
    directory: string | undefined,
    status: HarnessTerminal['status']
  ): HarnessTerminal['status'] | undefined {
    const current = created.get(id);
    if (!current || (directory !== undefined && current.cwd !== directory)) return undefined;
    if (current === tracked && current.status !== 'exited') current.status = status;
    return current.status;
  }

  function reportFailure(code: TerminalFailureCode, error?: unknown): void {
    const status = error instanceof Kilo2HttpError ? error.status : undefined;
    const fields = terminalFailureFieldsSchema.safeParse({
      terminalFailureCode: code,
      ...(status === undefined ? {} : { statusCode: status }),
    });
    emitControlDiagnostic(
      options.onDiagnostic,
      'control.terminal',
      fields.success ? fields.data : { terminalFailureCode: code }
    );
  }

  async function diagnose<T>(
    code: TerminalFailureCode,
    operation: () => T | Promise<T>
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      reportFailure(code, error);
      throw error;
    }
  }

  let activeDeletes = 0;
  const pendingDeletes: (() => void)[] = [];

  async function acquireDeleteSlot(): Promise<void> {
    if (activeDeletes < TERMINAL_CLEANUP_CONCURRENCY) {
      activeDeletes += 1;
      return;
    }
    await new Promise<void>(resolve => pendingDeletes.push(resolve));
  }

  function releaseDeleteSlot(): void {
    const next = pendingDeletes.shift();
    if (next) next();
    else activeDeletes -= 1;
  }

  async function remove(path: string, signal?: AbortSignal) {
    await acquireDeleteSlot();
    try {
      signal?.throwIfAborted();
      try {
        await api.request(path, { method: 'DELETE', signal });
      } catch (error) {
        if (!(error instanceof Kilo2HttpError && error.status === 404)) throw error;
      }
    } finally {
      releaseDeleteSlot();
    }
  }

  async function removeSessionTerminals(sessionId: string, signal?: AbortSignal) {
    const terminals = await diagnose('cleanup_list_failed', async () =>
      z
        .array(z.object({ id: z.string(), sessionID: z.string() }))
        .parse(await api.data(sessionTerminalsPath(sessionId), { signal }))
    );
    if (terminals.length > MAX_SESSION_TERMINALS) {
      reportFailure('cleanup_limit_exceeded');
      throw new Error('Kilo v2 terminal cleanup exceeded its bounded window');
    }
    if (terminals.some(terminal => terminal.sessionID !== sessionId)) {
      reportFailure('cleanup_owner_mismatch');
      throw new Error('Kilo v2 terminal belongs to another session');
    }
    await mapWithConcurrency(
      terminals,
      TERMINAL_CLEANUP_CONCURRENCY,
      async terminal => {
        await diagnose('cleanup_delete_failed', () =>
          remove(persistentPtyPath(terminal.id), signal)
        );
        created.delete(terminal.id);
      },
      signal
    );
  }

  const terminals: HarnessTerminals &
    Required<Pick<HarnessTerminals, 'peekPtyStatus' | 'getPtyStatus' | 'markPtyExited'>> = {
    async createPty(input) {
      const pty = await diagnose('create_failed', async () =>
        persistentPtySchema.parse(
          await api.data(sessionTerminalsPath(input.sessionId), {
            method: 'POST',
            body: { args: [], cwd: input.cwd, title: input.title, env: input.env },
          })
        )
      );
      created.set(pty.id, { cwd: pty.cwd, status: pty.status });
      return toHarnessTerminal(pty);
    },
    peekPtyStatus(id, directory) {
      const tracked = created.get(id);
      if (!tracked || (directory !== undefined && tracked.cwd !== directory)) return undefined;
      return tracked.status;
    },
    async getPtyStatus(id, directory, signal) {
      const tracked = created.get(id);
      if (!tracked || (directory !== undefined && tracked.cwd !== directory)) return undefined;
      if (tracked.status === 'exited') return 'exited';
      try {
        const pty = persistentPtySchema.parse(await api.data(persistentPtyPath(id), { signal }));
        return updatePtyStatus(id, tracked, directory, pty.status);
      } catch (error) {
        if (error instanceof Kilo2HttpError && error.status === 404) {
          if (created.get(id) === tracked) created.delete(id);
          return undefined;
        }
        reportFailure('idle_probe_failed', error);
        throw error;
      }
    },
    markPtyExited(id, directory) {
      const tracked = created.get(id);
      if (!tracked || (directory !== undefined && tracked.cwd !== directory)) return;
      tracked.status = 'exited';
    },
    async resizePty(id, size, directory) {
      const tracked = created.get(id);
      return diagnose('resize_failed', async () => {
        try {
          const pty = persistentPtySchema.parse(
            await api.data(persistentPtyPath(id), { method: 'PUT', body: { size } })
          );
          if (tracked) {
            const status = updatePtyStatus(id, tracked, directory, pty.status);
            if (status !== undefined) pty.status = status;
          }
          return toHarnessTerminal(pty);
        } catch (error) {
          if (
            error instanceof Kilo2HttpError &&
            error.status === 404 &&
            created.get(id) === tracked
          ) {
            created.delete(id);
          }
          throw error;
        }
      });
    },
    async deletePty(id) {
      await diagnose('delete_failed', () => remove(persistentPtyPath(id)));
      created.delete(id);
      return true;
    },
    async connectPty(id, directory, attachmentId) {
      const tracked = created.get(id);
      const snapshot = await diagnose('snapshot_failed', async () => {
        try {
          return snapshotSchema.parse(await api.data(`${persistentPtyPath(id)}/snapshot`));
        } catch (error) {
          if (
            error instanceof Kilo2HttpError &&
            error.status === 404 &&
            created.get(id) === tracked
          ) {
            created.delete(id);
          }
          throw error;
        }
      });
      const currentStatus = tracked
        ? updatePtyStatus(id, tracked, directory, snapshot.info.status)
        : undefined;
      const status = currentStatus ?? snapshot.info.status;
      const url = new URL(`${persistentPtyPath(id)}/connect`, options.server.url);
      url.searchParams.set('cursor', String(snapshot.info.output.tail));
      url.searchParams.set('attachment_id', attachmentId);
      url.searchParams.set('takeover', 'true');
      url.searchParams.set('input_protocol', PERSISTENT_PTY_INPUT_PROTOCOL);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const Socket = WebSocket as typeof WebSocket & {
        new (url: string, options: { headers: Record<string, string> }): WebSocket;
      };
      const greeting: PersistentPtySnapshotMessage = {
        type: 'snapshot',
        size: snapshot.info.size,
        checkpoint: snapshot.checkpoint,
      };
      let socket: WebSocket;
      try {
        socket = new Socket(url.toString(), { headers: kiloServerHeaders(options.server) });
      } catch (error) {
        reportFailure('connect_failed', error);
        throw error;
      }
      socket.addEventListener('error', () => reportFailure('connect_failed'), { once: true });
      return { socket, greeting: JSON.stringify(greeting), status };
    },
    async isIdle(directory, signal) {
      const isLive = (pty: TrackedTerminal) => pty.cwd === directory && pty.status === 'running';
      await Promise.all(
        [...created]
          .filter(([, pty]) => isLive(pty))
          .map(async ([id, tracked]) => {
            try {
              const pty = persistentPtySchema.parse(
                await api.data(persistentPtyPath(id), { signal })
              );
              updatePtyStatus(id, tracked, directory, pty.status);
            } catch (error) {
              if (!(error instanceof Kilo2HttpError && error.status === 404)) {
                reportFailure('idle_probe_failed', error);
                throw error;
              }
              if (created.get(id) === tracked) created.delete(id);
            }
          })
      );
      return ![...created.values()].some(isLive);
    },
  };

  return {
    terminals,
    removeSessionTerminals,
    async closeDirectory(directory: string) {
      const sessionIds = await diagnose('cleanup_list_failed', () =>
        options.listSessionIds(directory)
      );
      await mapWithConcurrency(sessionIds, TERMINAL_CLEANUP_CONCURRENCY, async sessionId => {
        try {
          await removeSessionTerminals(sessionId);
        } catch {
          // Keep one failed session from skipping cleanup of the others.
        }
      });
      const tracked = [...created].filter(([, pty]) => pty.cwd === directory);
      await mapWithConcurrency(tracked, TERMINAL_CLEANUP_CONCURRENCY, async ([id]) => {
        await diagnose('cleanup_delete_failed', () => remove(persistentPtyPath(id)));
        created.delete(id);
      });
    },
  };
}
