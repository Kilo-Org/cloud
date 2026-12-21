import {
  sessionTerminalCreateResultSchema,
  sessionTerminalResizeResultSchema,
  type ControlErrorCode,
  type SessionRequestIdentity,
  type SessionTerminalClosePayload,
  type SessionTerminalCloseResult,
  type SessionTerminalConnectPayload,
  type SessionTerminalConnectResult,
  type SessionTerminalCreatePayload,
  type SessionTerminalCreateResult,
  type SessionTerminalResizePayload,
  type SessionTerminalResizeResult,
} from '../../../src/shared/sandbox-control-protocol.js';
import { PNPM_STORE_DIR, PNPM_STORE_ENV_VAR } from '../../../src/shared/runtime-environment.js';
import { closeWebSocketQuietly } from '../../../src/shared/websocket-close.js';
import { KILO_SERVER_CHILD_ENV_SCRUB } from '../kilo-server-auth.js';
import { isKiloServerUnreachableError } from '../kilo-api.js';
import { directoryForSession, forgetAttachedRoot, rootForSession } from './session-directories.js';
import type { HarnessTerminal, HarnessTerminals } from '../control-plane/harness.js';

type TerminalKiloClient = Pick<
  HarnessTerminals,
  | 'createPty'
  | 'resizePty'
  | 'deletePty'
  | 'connectPty'
  | 'peekPtyStatus'
  | 'getPtyStatus'
  | 'markPtyExited'
>;

export type TerminalRuntimePort = {
  identity?: SessionRequestIdentity;
  isolation?: 'per-session' | 'directory-shared';
  env: Record<string, string>;
  kiloClient: TerminalKiloClient;
};

type AttachedTerminalSession = SessionRequestIdentity & {
  wrapperInstanceId: string;
};

type OwnedTerminal = AttachedTerminalSession & {
  ptyId: string;
  operationId: string;
  ownerId?: string;
  kiloClient: TerminalKiloClient;
  state: 'running' | 'ended';
  /** Last background liveness probe start, for rate limiting. */
  probedAt?: number;
};

type TerminalCreationOperation = AttachedTerminalSession & {
  cols?: number;
  rows?: number;
  promise: Promise<SessionTerminalCreateResult>;
  settled: boolean;
};

type TerminalBridge = {
  terminal: OwnedTerminal;
  ownerId: string;
  bridgeGeneration: string;
  reverse: WebSocket;
  local?: WebSocket;
  connection?: Promise<SessionTerminalConnectResult>;
  closing: boolean;
};

type AuthenticatedWebSocketConstructor = typeof WebSocket & {
  new (url: string, options: { headers: Record<string, string>; proxy?: string }): WebSocket;
};

const MAX_TERMINAL_BUFFERED_BYTES = 1024 * 1024;
const TERMINAL_LIVENESS_PROBE_INTERVAL_MS = 100;
const TERMINAL_LIVENESS_PROBE_TIMEOUT_MS = 10_000;

const WORKSPACE_TERMINAL_ENV = {
  PROMPT_COMMAND: "PS1='\\n\\W\\n\\$ '",
  PS1: '\\n\\W\\n\\$ ',
  [PNPM_STORE_ENV_VAR]: PNPM_STORE_DIR,
} satisfies Record<string, string>;

export class ControlTerminalRuntimeError extends Error {
  constructor(
    readonly code: ControlErrorCode,
    message: string,
    readonly retryable: boolean
  ) {
    super(message);
    this.name = 'ControlTerminalRuntimeError';
  }
}

export type ControlTerminalRuntime = {
  rememberAttachedSession(identity: SessionRequestIdentity): void;
  detachSession(identity: SessionRequestIdentity): Promise<void>;
  detachDirectory(directory: string): Promise<void>;
  hasActivePty(identity: SessionRequestIdentity): boolean;
  beginRecoveryRetirement(identity: SessionRequestIdentity): void;
  endRecoveryRetirement(identity: SessionRequestIdentity): void;
  create(
    identity: SessionRequestIdentity,
    payload: SessionTerminalCreatePayload
  ): Promise<SessionTerminalCreateResult>;
  resize(
    identity: SessionRequestIdentity,
    payload: SessionTerminalResizePayload
  ): Promise<SessionTerminalResizeResult>;
  close(
    identity: SessionRequestIdentity,
    payload: SessionTerminalClosePayload
  ): Promise<SessionTerminalCloseResult>;
  connect(
    identity: SessionRequestIdentity,
    payload: SessionTerminalConnectPayload
  ): Promise<SessionTerminalConnectResult>;
  shutdown(): void;
};

function sameSession(left: SessionRequestIdentity, right: SessionRequestIdentity): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.kiloSessionId === right.kiloSessionId &&
    left.directory === right.directory
  );
}

const SESSION_UNAUTHORIZED = {
  shutDown: 'Session runtime is shut down',
  kiloRuntimeMissing: 'Session kilo runtime missing',
  directoryMapMismatch: 'Session directory map mismatch',
  rootMapMismatch: 'Session root map mismatch',
  kiloSessionMismatch: 'Session kilo session mismatch',
  attachedDirectoryMismatch: 'Session attached directory mismatch',
  staleKiloRuntime: 'Session stale kilo runtime',
  duplicateKiloSession: 'Session duplicate kilo session',
  wrapperMismatch: 'Session wrapper mismatch',
} as const;

function rejectUnauthorized(reason: keyof typeof SESSION_UNAUTHORIZED): never {
  throw new ControlTerminalRuntimeError('unauthorized', SESSION_UNAUTHORIZED[reason], false);
}

function safeKiloFailure(error: unknown, message: string): ControlTerminalRuntimeError {
  if (error instanceof ControlTerminalRuntimeError) return error;
  return new ControlTerminalRuntimeError('not_ready', message, isKiloServerUnreachableError(error));
}

function closeSocket(socket: WebSocket | undefined, code: number, reason: string): void {
  if (
    !socket ||
    (socket.readyState !== WebSocket.CONNECTING && socket.readyState !== WebSocket.OPEN)
  ) {
    return;
  }
  closeWebSocketQuietly(socket, code, reason);
}

function missingPtyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false;
  const status = (error as { status?: unknown }).status;
  return status === 404 || status === 410;
}

function waitForSocketOpen(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
  if (socket.readyState !== WebSocket.CONNECTING) {
    return Promise.reject(
      new ControlTerminalRuntimeError('not_ready', 'Terminal transport failed', true)
    );
  }

  return new Promise((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onFailure = () => {
      cleanup();
      reject(new ControlTerminalRuntimeError('not_ready', 'Terminal transport failed', true));
    };
    const cleanup = () => {
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onFailure);
      socket.removeEventListener('close', onFailure);
    };

    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onFailure);
    socket.addEventListener('close', onFailure);
  });
}

export function createControlTerminalRuntime(options: {
  controlUrl: string;
  proxyUrl?: string;
  wrapperInstanceId: string;
  getKiloRuntime: (identity: SessionRequestIdentity) => TerminalRuntimePort | undefined;
  getRetainedKiloRuntime?: (identity: SessionRequestIdentity) => TerminalRuntimePort | undefined;
  onInput?: (identity: SessionRequestIdentity) => void;
}): ControlTerminalRuntime {
  const { wrapperInstanceId } = options;
  const controlOrigin = new URL(options.controlUrl).origin;
  const attachedSessions = new Map<string, AttachedTerminalSession>();
  const terminals = new Map<string, OwnedTerminal>();
  const operations = new Map<string, TerminalCreationOperation>();
  const bridges = new Map<string, TerminalBridge>();
  const terminalProbes = new Map<string, Promise<void>>();
  const recoveringSessions = new Set<string>();
  let shutDown = false;

  function currentKiloRuntime(identity: SessionRequestIdentity): TerminalRuntimePort {
    const kiloRuntime = options.getKiloRuntime(identity);
    if (!kiloRuntime) {
      throw new ControlTerminalRuntimeError('not_ready', 'Kilo worktree is not available', true);
    }
    return kiloRuntime;
  }

  function requireAttached(identity: SessionRequestIdentity): AttachedTerminalSession {
    const attached = attachedSessions.get(identity.sessionId);
    if (!attached || shutDown || recoveringSessions.has(identity.sessionId)) {
      throw new ControlTerminalRuntimeError('not_ready', 'Terminal session is not attached', true);
    }
    if (attached.wrapperInstanceId !== wrapperInstanceId) rejectUnauthorized('wrapperMismatch');
    if (attached.kiloSessionId !== identity.kiloSessionId)
      rejectUnauthorized('kiloSessionMismatch');
    if (attached.directory !== identity.directory) rejectUnauthorized('attachedDirectoryMismatch');
    if (directoryForSession(identity.kiloSessionId) !== identity.directory)
      rejectUnauthorized('directoryMapMismatch');
    if (rootForSession(identity.kiloSessionId) !== identity.kiloSessionId)
      rejectUnauthorized('rootMapMismatch');
    const runtime = options.getKiloRuntime(identity);
    if (
      !runtime ||
      (runtime.isolation === 'per-session' &&
        (!runtime.identity || !sameSession(runtime.identity, identity)))
    ) {
      throw new ControlTerminalRuntimeError('not_ready', 'Kilo worktree is not available', true);
    }
    return attached;
  }

  function requireTerminal(
    identity: SessionRequestIdentity,
    ptyId: string,
    allowEnded = false
  ): OwnedTerminal {
    const attached = requireAttached(identity);
    const terminal = terminals.get(ptyId);
    if (
      !terminal ||
      terminal.wrapperInstanceId !== attached.wrapperInstanceId ||
      !sameSession(terminal, attached)
    ) {
      throw new ControlTerminalRuntimeError('unauthorized', 'Terminal ownership mismatch', false);
    }
    if (!allowEnded && terminal.state !== 'running') {
      throw new ControlTerminalRuntimeError('not_ready', 'PTY session ended', false);
    }
    return terminal;
  }

  function isCurrentBridge(bridge: TerminalBridge): boolean {
    return (
      !bridge.closing &&
      bridges.get(bridge.terminal.ptyId) === bridge &&
      terminals.get(bridge.terminal.ptyId) === bridge.terminal &&
      attachedSessions.get(bridge.terminal.sessionId)?.wrapperInstanceId === wrapperInstanceId
    );
  }

  function closeBridge(bridge: TerminalBridge, code: number, reason: string): void {
    if (bridge.closing) return;
    bridge.closing = true;
    if (bridges.get(bridge.terminal.ptyId) === bridge) {
      bridges.delete(bridge.terminal.ptyId);
    }
    closeSocket(bridge.reverse, code, reason);
    closeSocket(bridge.local, code, reason);
  }

  function forwardMessage(
    bridge: TerminalBridge,
    target: WebSocket | undefined,
    data: unknown
  ): void {
    if (!isCurrentBridge(bridge)) return;
    if (
      !target ||
      target.readyState !== WebSocket.OPEN ||
      (typeof data !== 'string' && !(data instanceof ArrayBuffer))
    ) {
      scheduleTerminalProbe(bridge.terminal);
      closeBridge(bridge, 1011, 'Terminal transport failed');
      return;
    }

    const messageBytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    if (messageBytes > MAX_TERMINAL_BUFFERED_BYTES) {
      scheduleTerminalProbe(bridge.terminal);
      closeBridge(bridge, 1009, 'Terminal message too large');
      return;
    }
    if (target.bufferedAmount + messageBytes > MAX_TERMINAL_BUFFERED_BYTES) {
      scheduleTerminalProbe(bridge.terminal);
      closeBridge(bridge, 1011, 'Terminal transport overloaded');
      return;
    }

    try {
      target.send(data);
    } catch {
      scheduleTerminalProbe(bridge.terminal);
      closeBridge(bridge, 1011, 'Terminal transport failed');
    }
  }

  function markTerminalEnded(terminal: OwnedTerminal, client?: TerminalKiloClient): void {
    terminal.state = 'ended';
    try {
      (client ?? terminal.kiloClient).markPtyExited?.(terminal.ptyId, terminal.directory);
    } catch {
      // Canonical bookkeeping must not turn an observed exit into a failure.
    }
  }

  function liveTerminalClient(terminal: OwnedTerminal): TerminalKiloClient | undefined {
    let runtime: TerminalRuntimePort | undefined;
    try {
      runtime = options.getKiloRuntime(terminal);
    } catch {
      return undefined;
    }
    if (!runtime || runtime.kiloClient !== terminal.kiloClient) return undefined;
    return runtime.kiloClient;
  }

  async function isTerminalRunning(terminal: OwnedTerminal): Promise<boolean> {
    if (terminals.get(terminal.ptyId) !== terminal || terminal.state !== 'running') return false;
    const client = liveTerminalClient(terminal);
    if (!client) {
      markTerminalEnded(terminal);
      return false;
    }
    if (
      typeof client.peekPtyStatus === 'function' &&
      client.peekPtyStatus(terminal.ptyId, terminal.directory) !== 'running'
    ) {
      markTerminalEnded(terminal, client);
      return false;
    }
    if (typeof client.getPtyStatus !== 'function') return true;
    let status: HarnessTerminal['status'] | undefined;
    try {
      status = await client.getPtyStatus(
        terminal.ptyId,
        terminal.directory,
        AbortSignal.timeout(TERMINAL_LIVENESS_PROBE_TIMEOUT_MS)
      );
    } catch (error) {
      if (missingPtyError(error)) {
        markTerminalEnded(terminal, client);
        return false;
      }
      return terminal.state === 'running' && terminals.get(terminal.ptyId) === terminal;
    }
    if (shutDown || terminals.get(terminal.ptyId) !== terminal || terminal.state !== 'running') {
      return false;
    }
    if (status === 'running') return true;
    markTerminalEnded(terminal, client);
    return false;
  }

  function scheduleTerminalProbe(terminal: OwnedTerminal): void {
    if (shutDown || terminal.state !== 'running') return;
    const client = liveTerminalClient(terminal);
    if (!client) {
      markTerminalEnded(terminal);
      return;
    }
    if (typeof client.getPtyStatus !== 'function') return;
    if (terminalProbes.has(terminal.ptyId)) return;
    const now = Date.now();
    if (now - (terminal.probedAt ?? 0) < TERMINAL_LIVENESS_PROBE_INTERVAL_MS) return;
    terminal.probedAt = now;
    const probe = isTerminalRunning(terminal)
      .catch(() => false)
      .then(() => {
        if (terminalProbes.get(terminal.ptyId) === probe) {
          terminalProbes.delete(terminal.ptyId);
        }
      });
    terminalProbes.set(terminal.ptyId, probe);
  }

  async function createTerminal(
    attached: AttachedTerminalSession,
    payload: SessionTerminalCreatePayload
  ): Promise<SessionTerminalCreateResult> {
    let createdPtyId: string | undefined;
    const { kiloClient, env } = currentKiloRuntime(attached);
    try {
      const created = await kiloClient.createPty({
        sessionId: attached.kiloSessionId,
        cwd: attached.directory,
        title: 'Workspace terminal',
        env: {
          ...env,
          ...WORKSPACE_TERMINAL_ENV,
          ...KILO_SERVER_CHILD_ENV_SCRUB,
          // kilo serve's own environment points BASH_ENV and ENV at the
          // wrapper's runtime-directory scrub scripts; clear those paths unless
          // the runtime itself configured startup files.
          BASH_ENV: env.BASH_ENV ?? '',
          ENV: env.ENV ?? '',
        },
      });
      createdPtyId = created.id;
      if (attachedSessions.get(attached.sessionId) !== attached) {
        throw new ControlTerminalRuntimeError(
          'not_ready',
          'Terminal session is no longer attached',
          false
        );
      }

      const pty =
        payload.cols !== undefined && payload.rows !== undefined
          ? await kiloClient.resizePty(
              created.id,
              { cols: payload.cols, rows: payload.rows },
              attached.directory
            )
          : created;
      if (attachedSessions.get(attached.sessionId) !== attached) {
        throw new ControlTerminalRuntimeError(
          'not_ready',
          'Terminal session is no longer attached',
          false
        );
      }

      const result = sessionTerminalCreateResultSchema.safeParse({ pty });
      if (
        !result.success ||
        result.data.pty.id !== created.id ||
        result.data.pty.cwd !== attached.directory
      ) {
        throw new ControlTerminalRuntimeError('protocol_error', 'Invalid terminal response', false);
      }
      if (terminals.has(created.id)) {
        throw new ControlTerminalRuntimeError('unauthorized', 'Terminal ownership mismatch', false);
      }

      const owned: OwnedTerminal = {
        ...attached,
        ptyId: created.id,
        operationId: payload.operationId,
        kiloClient,
        state: result.data.pty.status === 'exited' ? 'ended' : 'running',
      };
      terminals.set(created.id, owned);
      if (owned.state === 'ended') markTerminalEnded(owned, kiloClient);
      return result.data;
    } catch (error) {
      if (createdPtyId !== undefined) {
        await kiloClient.deletePty(createdPtyId, attached.directory).catch(() => undefined);
      }
      throw safeKiloFailure(error, 'Terminal creation failed');
    }
  }

  async function establishBridge(bridge: TerminalBridge): Promise<SessionTerminalConnectResult> {
    try {
      await waitForSocketOpen(bridge.reverse);
      if (!isCurrentBridge(bridge)) {
        throw new ControlTerminalRuntimeError(
          'not_ready',
          'Terminal connection was replaced',
          true
        );
      }

      const connection = await currentKiloRuntime(bridge.terminal)
        .kiloClient.connectPty(
          bridge.terminal.ptyId,
          bridge.terminal.directory,
          bridge.bridgeGeneration
        )
        .catch(error => {
          if (missingPtyError(error)) markTerminalEnded(bridge.terminal);
          throw error;
        });
      if (connection.status === 'exited') {
        closeSocket(connection.socket, 1000, 'PTY session ended');
        markTerminalEnded(bridge.terminal);
        throw new ControlTerminalRuntimeError('not_ready', 'PTY session ended', false);
      }
      const { socket: local, greeting } = connection;
      if (!isCurrentBridge(bridge)) {
        closeSocket(local, 1000, 'Terminal connection replaced');
        throw new ControlTerminalRuntimeError(
          'not_ready',
          'Terminal connection was replaced',
          true
        );
      }
      local.binaryType = 'arraybuffer';
      bridge.local = local;
      // The greeting precedes any socket message: those arrive in later tasks.
      if (greeting !== undefined) forwardMessage(bridge, bridge.reverse, greeting);
      local.onmessage = event => forwardMessage(bridge, bridge.reverse, event.data);
      local.onerror = () => {
        if (!isCurrentBridge(bridge)) return;
        scheduleTerminalProbe(bridge.terminal);
        closeBridge(bridge, 1011, 'Terminal transport failed');
      };
      local.onclose = event => {
        if (!isCurrentBridge(bridge)) return;
        if (event.code === 1000) {
          markTerminalEnded(bridge.terminal);
          closeBridge(bridge, 1000, 'PTY session ended');
          return;
        }
        scheduleTerminalProbe(bridge.terminal);
        closeBridge(bridge, 1011, 'Terminal transport failed');
      };

      await waitForSocketOpen(local);
      if (!isCurrentBridge(bridge)) {
        throw new ControlTerminalRuntimeError(
          'not_ready',
          'Terminal connection was replaced',
          true
        );
      }
      return { connected: true };
    } catch (error) {
      closeBridge(bridge, 1011, 'Terminal transport failed');
      if (error instanceof ControlTerminalRuntimeError) throw error;
      throw new ControlTerminalRuntimeError('not_ready', 'Terminal transport failed', true);
    }
  }

  async function detachSession(identity: SessionRequestIdentity): Promise<void> {
    const attached = attachedSessions.get(identity.sessionId);
    if (!attached) return;
    if (attached.kiloSessionId !== identity.kiloSessionId)
      rejectUnauthorized('kiloSessionMismatch');
    if (attached.directory !== identity.directory) rejectUnauthorized('attachedDirectoryMismatch');

    attachedSessions.delete(identity.sessionId);

    const pending: Promise<unknown>[] = [];
    for (const [operationId, operation] of operations) {
      if (!sameSession(operation, attached)) continue;
      operations.delete(operationId);
      pending.push(operation.promise);
    }

    for (const [ptyId, terminal] of terminals) {
      if (!sameSession(terminal, attached)) continue;
      const bridge = bridges.get(ptyId);
      if (bridge) closeBridge(bridge, 1000, 'PTY session ended');
      terminals.delete(ptyId);
      // Best-effort cleanup. A runtime that is merely starting (for example a
      // credential-refresh idle probe) is absent from the current lookup while
      // its server and PTYs are still live, so fall back to the retained
      // runtime. Skip only when both are gone (truly retired).
      const kiloRuntime =
        options.getKiloRuntime(terminal) ?? options.getRetainedKiloRuntime?.(terminal);
      if (kiloRuntime) {
        pending.push(kiloRuntime.kiloClient.deletePty(ptyId, terminal.directory));
      }
    }

    await Promise.allSettled(pending);
  }

  function hasActivePty(identity: SessionRequestIdentity): boolean {
    const attached = attachedSessions.get(identity.sessionId);
    if (!attached || !sameSession(attached, identity)) return false;
    for (const operation of operations.values()) {
      if (sameSession(operation, attached) && !operation.settled) return true;
    }
    let active = false;
    for (const terminal of terminals.values()) {
      if (!sameSession(terminal, attached) || terminal.state !== 'running') continue;
      const client = liveTerminalClient(terminal);
      if (!client) {
        markTerminalEnded(terminal);
        continue;
      }
      if (
        typeof client.peekPtyStatus === 'function' &&
        client.peekPtyStatus(terminal.ptyId, terminal.directory) !== 'running'
      ) {
        markTerminalEnded(terminal, client);
        continue;
      }
      if (typeof client.getPtyStatus === 'function') scheduleTerminalProbe(terminal);
      active = true;
    }
    return active;
  }

  function beginRecoveryRetirement(identity: SessionRequestIdentity): void {
    const attached = attachedSessions.get(identity.sessionId);
    if (attached && !sameSession(attached, identity)) {
      throw new ControlTerminalRuntimeError(
        'unauthorized',
        'Terminal session ownership mismatch',
        false
      );
    }
    if (hasActivePty(identity)) {
      throw new ControlTerminalRuntimeError('session_busy', 'Session has an active PTY', true);
    }
    recoveringSessions.add(identity.sessionId);
  }

  function endRecoveryRetirement(identity: SessionRequestIdentity): void {
    recoveringSessions.delete(identity.sessionId);
  }

  return {
    rememberAttachedSession(identity) {
      const kiloRuntime = options.getKiloRuntime(identity);
      if (shutDown) rejectUnauthorized('shutDown');
      if (!kiloRuntime) rejectUnauthorized('kiloRuntimeMissing');
      if (
        kiloRuntime.isolation === 'per-session' &&
        (!kiloRuntime.identity || !sameSession(kiloRuntime.identity, identity))
      ) {
        rejectUnauthorized('kiloSessionMismatch');
      }
      if (directoryForSession(identity.kiloSessionId) !== identity.directory)
        rejectUnauthorized('directoryMapMismatch');
      if (rootForSession(identity.kiloSessionId) !== identity.kiloSessionId)
        rejectUnauthorized('rootMapMismatch');

      const existing = attachedSessions.get(identity.sessionId);
      if (existing) {
        if (existing.kiloSessionId !== identity.kiloSessionId)
          rejectUnauthorized('kiloSessionMismatch');
        if (existing.directory !== identity.directory)
          rejectUnauthorized('attachedDirectoryMismatch');
        if (existing.wrapperInstanceId !== wrapperInstanceId) {
          existing.wrapperInstanceId = wrapperInstanceId;
        }
        return;
      }

      for (const attached of attachedSessions.values()) {
        if (attached.kiloSessionId === identity.kiloSessionId)
          rejectUnauthorized('duplicateKiloSession');
      }

      attachedSessions.set(identity.sessionId, { ...identity, wrapperInstanceId });
    },

    detachSession,

    async detachDirectory(directory) {
      const sessions = [...attachedSessions.values()].filter(
        session => session.directory === directory
      );
      await Promise.all(sessions.map(detachSession));
    },

    async create(identity, payload) {
      const existing = operations.get(payload.operationId);
      if (existing) {
        if (
          existing.wrapperInstanceId !== wrapperInstanceId ||
          !sameSession(existing, identity) ||
          existing.cols !== payload.cols ||
          existing.rows !== payload.rows
        ) {
          throw new ControlTerminalRuntimeError(
            'idempotency_conflict',
            'Terminal operation identity mismatch',
            false
          );
        }
        requireAttached(identity);
        return existing.promise;
      }

      const attached = requireAttached(identity);
      const promise = Promise.resolve().then(() => createTerminal(attached, payload));
      const operation: TerminalCreationOperation = {
        ...attached,
        ...(payload.cols !== undefined ? { cols: payload.cols } : {}),
        ...(payload.rows !== undefined ? { rows: payload.rows } : {}),
        promise,
        settled: false,
      };
      operations.set(payload.operationId, operation);
      void promise.then(
        () => {
          operation.settled = true;
        },
        () => {
          operation.settled = true;
          if (operations.get(payload.operationId) === operation) {
            operations.delete(payload.operationId);
          }
        }
      );
      return promise;
    },

    async resize(identity, payload) {
      const terminal = requireTerminal(identity, payload.ptyId);
      if (!(await isTerminalRunning(terminal))) {
        throw new ControlTerminalRuntimeError('not_ready', 'PTY session ended', false);
      }
      try {
        const kiloClient = currentKiloRuntime(terminal).kiloClient;
        const pty = await kiloClient.resizePty(
          payload.ptyId,
          { cols: payload.cols, rows: payload.rows },
          terminal.directory
        );
        if (pty.status === 'exited') markTerminalEnded(terminal, kiloClient);
        if (terminals.get(payload.ptyId) !== terminal) {
          throw new ControlTerminalRuntimeError(
            'unauthorized',
            'Terminal ownership mismatch',
            false
          );
        }
        const result = sessionTerminalResizeResultSchema.safeParse({ pty });
        if (
          !result.success ||
          result.data.pty.id !== payload.ptyId ||
          result.data.pty.cwd !== terminal.directory
        ) {
          throw new ControlTerminalRuntimeError(
            'protocol_error',
            'Invalid terminal response',
            false
          );
        }
        return result.data;
      } catch (error) {
        if (missingPtyError(error)) markTerminalEnded(terminal);
        throw safeKiloFailure(error, 'Terminal resize failed');
      }
    },

    async close(identity, payload) {
      const terminal = requireTerminal(identity, payload.ptyId, true);
      try {
        const success = await currentKiloRuntime(terminal).kiloClient.deletePty(
          payload.ptyId,
          terminal.directory
        );
        if (success && terminals.get(payload.ptyId) === terminal) {
          const bridge = bridges.get(payload.ptyId);
          if (bridge) closeBridge(bridge, 1000, 'PTY session ended');
          terminals.delete(payload.ptyId);
          const operation = operations.get(terminal.operationId);
          if (operation && sameSession(operation, terminal)) {
            operations.delete(terminal.operationId);
          }
        }
        return { success };
      } catch (error) {
        throw safeKiloFailure(error, 'Terminal closure failed');
      }
    },

    async connect(identity, payload) {
      const terminal = requireTerminal(identity, payload.ptyId);
      if (terminal.ownerId !== undefined && terminal.ownerId !== payload.ownerId) {
        throw new ControlTerminalRuntimeError('unauthorized', 'Terminal owner mismatch', false);
      }
      if (!(await isTerminalRunning(terminal))) {
        throw new ControlTerminalRuntimeError('not_ready', 'PTY session ended', false);
      }
      const currentTerminal = requireTerminal(identity, payload.ptyId);
      if (currentTerminal !== terminal) {
        throw new ControlTerminalRuntimeError('unauthorized', 'Terminal ownership mismatch', false);
      }
      if (terminal.ownerId !== undefined && terminal.ownerId !== payload.ownerId) {
        throw new ControlTerminalRuntimeError('unauthorized', 'Terminal owner mismatch', false);
      }

      const current = bridges.get(payload.ptyId);
      if (current?.bridgeGeneration === payload.bridgeGeneration) {
        if (current.ownerId !== payload.ownerId || !current.connection) {
          throw new ControlTerminalRuntimeError(
            'unauthorized',
            'Terminal connection ownership mismatch',
            false
          );
        }
        return current.connection;
      }
      if (current) closeBridge(current, 4000, 'Terminal connection replaced');

      terminal.ownerId = payload.ownerId;
      const reverseUrl = new URL(controlOrigin);
      reverseUrl.pathname = `/sandbox-terminal/${encodeURIComponent(payload.ownerId)}/${encodeURIComponent(identity.sessionId)}/${encodeURIComponent(payload.ptyId)}`;
      reverseUrl.search = '';
      reverseUrl.hash = '';

      let reverse: WebSocket;
      try {
        const WebSocketImpl = WebSocket as AuthenticatedWebSocketConstructor;
        reverse = new WebSocketImpl(reverseUrl.toString(), {
          proxy: options.proxyUrl,
          headers: { Authorization: `Bearer ${payload.capability}` },
        });
      } catch {
        throw new ControlTerminalRuntimeError('not_ready', 'Terminal transport failed', true);
      }
      reverse.binaryType = 'arraybuffer';

      const bridge: TerminalBridge = {
        terminal,
        ownerId: payload.ownerId,
        bridgeGeneration: payload.bridgeGeneration,
        reverse,
        closing: false,
      };
      bridges.set(payload.ptyId, bridge);
      reverse.onmessage = event => {
        options.onInput?.(terminal);
        forwardMessage(bridge, bridge.local, event.data);
      };
      reverse.onerror = () => {
        if (!isCurrentBridge(bridge)) return;
        scheduleTerminalProbe(terminal);
        closeBridge(bridge, 1011, 'Terminal transport failed');
      };
      reverse.onclose = event => {
        if (!isCurrentBridge(bridge)) return;
        if (event.code === 1000 && event.reason === 'PTY session ended') {
          markTerminalEnded(terminal);
        } else {
          scheduleTerminalProbe(terminal);
        }
        closeBridge(bridge, 1000, 'Terminal connection closed');
      };
      const connection = establishBridge(bridge);
      bridge.connection = connection;
      return connection;
    },

    hasActivePty,
    beginRecoveryRetirement,
    endRecoveryRetirement,
    shutdown() {
      if (shutDown) return;
      shutDown = true;
      for (const bridge of bridges.values()) {
        closeBridge(bridge, 1000, 'PTY session ended');
      }
      for (const attached of attachedSessions.values()) {
        forgetAttachedRoot(attached.kiloSessionId, attached.directory);
      }
      bridges.clear();
      terminals.clear();
      operations.clear();
      terminalProbes.clear();
      attachedSessions.clear();
      recoveringSessions.clear();
    },
  };
}
