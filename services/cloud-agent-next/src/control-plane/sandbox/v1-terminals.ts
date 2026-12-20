import { timingSafeEqual } from '@kilocode/encryption';
import {
  generateSandboxCredential,
  hashSandboxCredential,
} from '../../sandbox-control/credential.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import type {
  ControlPlaneControlResult,
  ControlPlaneSandboxRequestFrame,
} from '../../shared/control-plane-protocol.js';
import {
  SANDBOX_TERMINAL_CAPABILITY_HEADER,
  SANDBOX_TERMINAL_CLOSE,
  SANDBOX_TERMINAL_LIMITS,
  sandboxTerminalIdSchema,
} from '../../shared/sandbox-terminal-protocol.js';
import { closeWebSocketQuietly } from '@kilocode/worker-utils/websocket-close';

/**
 * Internal Sandbox DO paths. Only the `/v1` terminal handler builds the client path, after it
 * authorizes the caller; only the Worker dial-back route builds the wrapper path.
 */
export const V1_TERMINAL_CLIENT_PATH = '/v1-terminal/client/';
export const V1_TERMINAL_WRAPPER_PATH = '/v1-terminal/wrapper/';

/** How long the wrapper has to present the single-use capability. */
const CAPABILITY_LIFETIME_MS = 45_000;
const CAPABILITY_PATTERN = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

export type V1TerminalDeps = {
  /** Whether the bound wrapper runs terminals; null when no wrapper is bound. */
  supported(): Promise<boolean | null>;
  /** One `sandbox.*` request to the bound wrapper. */
  request(frame: ControlPlaneSandboxRequestFrame): Promise<ControlPlaneControlResult>;
  /** Environment every workload command gets, such as network secret placeholders. */
  environment(): Record<string, string> | undefined;
};

type Bridge = {
  terminalId: string;
  client: WebSocket;
  wrapper: WebSocket | null;
  capabilityHash: string | null;
  capabilityExpiresAt: number;
  /** A newer client connection took this terminal before this bridge finished connecting. */
  superseded: boolean;
};

type Refusal = { ok: false; error: { code: string; message: string; retryable: boolean } };

const REFUSAL_STATUS: Record<string, number> = {
  not_found: 404,
  conflict: 409,
  terminal_unsupported: 409,
  sandbox_not_running: 409,
  not_ready: 409,
  workspace_not_ready: 409,
  capacity: 429,
  invalid_path: 400,
};

function refusal(code: string, message: string, retryable = false): Refusal {
  return { ok: false, error: { code, message, retryable } };
}

/** The DO's answer to a refused client upgrade; the `/v1` handler turns it into an API error. */
function refusalResponse(error: Refusal['error']): Response {
  return Response.json(error, { status: REFUSAL_STATUS[error.code] ?? 503 });
}

function frameBytes(data: string | ArrayBuffer): number {
  return typeof data === 'string' ? encoder.encode(data).byteLength : data.byteLength;
}

/**
 * Sandbox v1 terminals on the Sandbox DO. The wrapper owns each PTY; this class sends the
 * create, connect and close requests and pairs one client socket with the wrapper's dial-back
 * socket. The pairing lives only in memory: an eviction closes both sockets, and the client
 * reconnects to the same terminal.
 */
export class V1Terminals {
  private readonly bridges = new Map<string, Bridge>();

  constructor(private readonly deps: V1TerminalDeps) {}

  async create(input: {
    terminalId: string;
    cols: number;
    rows: number;
    cwd?: string;
  }): Promise<ControlPlaneControlResult> {
    const unsupported = await this.unsupported();
    if (unsupported !== null) return unsupported;
    const env = this.deps.environment();
    return this.deps.request({
      type: 'sandbox.terminal.create',
      requestId: crypto.randomUUID(),
      terminalId: input.terminalId,
      cols: input.cols,
      rows: input.rows,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(env === undefined ? {} : { env }),
    });
  }

  async close(terminalId: string): Promise<ControlPlaneControlResult> {
    const unsupported = await this.unsupported();
    if (unsupported !== null) return unsupported;
    return this.deps.request({
      type: 'sandbox.terminal.close',
      requestId: crypto.randomUUID(),
      terminalId,
    });
  }

  /** Handles one internal terminal upgrade, or returns null for another path. */
  upgrade(request: Request, url: URL): Promise<Response> | null {
    if (url.pathname.startsWith(V1_TERMINAL_CLIENT_PATH)) {
      const terminalId = sandboxTerminalIdSchema.safeParse(
        url.pathname.slice(V1_TERMINAL_CLIENT_PATH.length)
      );
      if (!terminalId.success) return Promise.resolve(new Response('Not found', { status: 404 }));
      return this.openClient(terminalId.data);
    }
    if (url.pathname.startsWith(V1_TERMINAL_WRAPPER_PATH)) {
      const terminalId = sandboxTerminalIdSchema.safeParse(
        url.pathname.slice(V1_TERMINAL_WRAPPER_PATH.length)
      );
      if (!terminalId.success) return Promise.resolve(new Response('Not found', { status: 404 }));
      return this.openWrapper(request, terminalId.data);
    }
    return null;
  }

  private async unsupported(): Promise<Refusal | null> {
    const supported = await this.deps.supported();
    if (supported === null) {
      return refusal('sandbox_not_running', 'The sandbox is not running', true);
    }
    if (!supported) {
      return refusal(
        'terminal_unsupported',
        'This sandbox runs an older runtime without terminals. Restart the sandbox to use them.'
      );
    }
    return null;
  }

  private async openClient(terminalId: string): Promise<Response> {
    const unsupported = await this.unsupported();
    if (unsupported !== null) return refusalResponse(unsupported.error);
    const capability = generateSandboxCredential();
    const capabilityHash = await hashSandboxCredential(capability);
    const pair = new WebSocketPair();
    const client = pair[1];
    client.accept();
    const bridge: Bridge = {
      terminalId,
      client,
      wrapper: null,
      capabilityHash,
      capabilityExpiresAt: Date.now() + CAPABILITY_LIFETIME_MS,
      superseded: false,
    };
    const previous = this.bridges.get(terminalId);
    this.bridges.set(terminalId, bridge);
    if (previous !== undefined) {
      previous.superseded = true;
      this.closeBridge(previous, SANDBOX_TERMINAL_CLOSE.replaced, 'Terminal connection replaced');
    }
    this.relay(bridge, client, 'client');
    let result: ControlPlaneControlResult;
    try {
      result = await this.deps.request({
        type: 'sandbox.terminal.connect',
        requestId: crypto.randomUUID(),
        terminalId,
        capability,
      });
    } catch {
      result = refusal('unavailable', 'The terminal connection failed', true);
    }
    bridge.capabilityHash = null;
    if (bridge.superseded) {
      closeWebSocketQuietly(
        client,
        SANDBOX_TERMINAL_CLOSE.replaced,
        'Terminal connection replaced'
      );
      return refusalResponse(refusal('conflict', 'A newer connection replaced this one').error);
    }
    if (!result.ok || bridge.wrapper === null) {
      this.closeBridge(bridge, 1011, 'Terminal connection failed');
      const error = result.ok
        ? { code: 'unavailable', message: 'The terminal did not connect', retryable: true }
        : result.error;
      logControlDiagnostic('sandbox_v1_terminal_connect_failed', { code: error.code }, 'warn');
      return refusalResponse(error);
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private async openWrapper(request: Request, terminalId: string): Promise<Response> {
    const capability = request.headers.get(SANDBOX_TERMINAL_CAPABILITY_HEADER);
    if (capability === null || !CAPABILITY_PATTERN.test(capability)) {
      return new Response('Unauthorized', { status: 401 });
    }
    const presented = await hashSandboxCredential(capability);
    const bridge = this.bridges.get(terminalId);
    if (
      bridge === undefined ||
      bridge.wrapper !== null ||
      bridge.capabilityHash === null ||
      bridge.capabilityExpiresAt <= Date.now() ||
      !timingSafeEqual(presented, bridge.capabilityHash)
    ) {
      return new Response('Unauthorized', { status: 401 });
    }
    bridge.capabilityHash = null;
    const pair = new WebSocketPair();
    const wrapper = pair[1];
    wrapper.accept();
    bridge.wrapper = wrapper;
    this.relay(bridge, wrapper, 'wrapper');
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Forwards one side's frames to the other and carries its close across. */
  private relay(bridge: Bridge, from: WebSocket, side: 'client' | 'wrapper'): void {
    // Binary frames then arrive as ArrayBuffer, so each one crosses synchronously and in order.
    from.binaryType = 'arraybuffer';
    from.addEventListener('message', event => {
      if (this.bridges.get(bridge.terminalId) !== bridge) return;
      const data = event.data as string | ArrayBuffer;
      if (frameBytes(data) > SANDBOX_TERMINAL_LIMITS.frameBytes) {
        logControlDiagnostic(
          'sandbox_v1_terminal_failed',
          { code: 'frame_too_large', side },
          'warn'
        );
        this.closeBridge(bridge, 1009, 'Terminal frame too large');
        return;
      }
      const peer = side === 'client' ? bridge.wrapper : bridge.client;
      if (peer === null) return;
      try {
        peer.send(data);
      } catch {
        logControlDiagnostic('sandbox_v1_terminal_failed', { code: 'send_failed', side }, 'warn');
        this.closeBridge(bridge, 1011, 'Terminal connection failed');
      }
    });
    from.addEventListener('close', event => {
      if (this.bridges.get(bridge.terminalId) !== bridge) return;
      // The wrapper's close code says how the terminal ended; the client's only that it left.
      if (side === 'wrapper') this.closeBridge(bridge, event.code, event.reason);
      else this.closeBridge(bridge, 1000, 'Client disconnected');
    });
    from.addEventListener('error', () => {
      if (this.bridges.get(bridge.terminalId) === bridge) {
        logControlDiagnostic('sandbox_v1_terminal_failed', { code: 'socket_error', side }, 'warn');
        this.closeBridge(bridge, 1011, 'Terminal connection failed');
      }
    });
  }

  private closeBridge(bridge: Bridge, code: number, reason: string): void {
    if (this.bridges.get(bridge.terminalId) === bridge) this.bridges.delete(bridge.terminalId);
    bridge.capabilityHash = null;
    closeWebSocketQuietly(bridge.client, code, reason);
    if (bridge.wrapper !== null) closeWebSocketQuietly(bridge.wrapper, code, reason);
  }
}
