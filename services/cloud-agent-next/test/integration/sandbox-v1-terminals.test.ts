import { env, SELF } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/sandbox-control/diagnostics.js', () => ({ logControlDiagnostic: vi.fn() }));

import { resolveSecret } from '../../src/auth.js';
import { logControlDiagnostic } from '../../src/sandbox-control/diagnostics.js';
import { mintSandboxLaunchCredential } from '../../src/sandbox-control/credential.js';
import {
  SANDBOX_TERMINAL_CAPABILITY_HEADER,
  SANDBOX_TERMINAL_LIMITS,
} from '../../src/shared/sandbox-terminal-protocol.js';
import {
  V1Terminals,
  V1_TERMINAL_CLIENT_PATH,
  V1_TERMINAL_WRAPPER_PATH,
} from '../../src/control-plane/sandbox/v1-terminals.js';
import { connectRefusal, relayAuthorized } from '../../src/v1/terminals.js';
import { V1Failure } from '../../src/v1/errors.js';
import type { V1Auth } from '../../src/v1/auth.js';
import type {
  ControlPlaneControlResult,
  ControlPlaneSandboxRequestFrame,
} from '../../src/shared/control-plane-protocol.js';

const TERMINAL_ID = '00000000-0000-4000-8000-000000000001';

type Wrapper = { socket: WebSocket; received: unknown[]; closes: CloseEvent[] };

/**
 * A fake wrapper behind `deps.request`: on a connect frame it dials the wrapper path with the
 * capability it was given, as the real wrapper does, and replies only after its socket is open.
 */
function setup(
  options: {
    supported?: boolean | null;
    connect?: (frame: ControlPlaneSandboxRequestFrame) => ControlPlaneControlResult | null;
    /** Runs before the wrapper dials back, so a test can hold the connect request in flight. */
    beforeConnect?: (frame: ControlPlaneSandboxRequestFrame) => void | Promise<void>;
    /** Runs after the wrapper dialed back, before it answers the connect request. */
    beforeReply?: (socket: WebSocket) => void | Promise<void>;
  } = {}
) {
  const frames: ControlPlaneSandboxRequestFrame[] = [];
  const wrappers: Wrapper[] = [];
  const terminals: V1Terminals = new V1Terminals({
    supported: async () => (options.supported === undefined ? true : options.supported),
    environment: () => ({ SECRET_PLACEHOLDER: 'placeholder' }),
    request: async frame => {
      frames.push(frame);
      if (frame.type !== 'sandbox.terminal.connect') return { ok: true, result: {} };
      const refusal = options.connect?.(frame) ?? null;
      if (refusal !== null) return refusal;
      await options.beforeConnect?.(frame);
      const response = await dialWrapper(terminals, frame.terminalId, frame.capability);
      if (response.webSocket === null) return { ok: true, result: {} };
      const wrapper: Wrapper = { socket: response.webSocket, received: [], closes: [] };
      wrapper.socket.accept();
      wrapper.socket.binaryType = 'arraybuffer';
      wrapper.socket.addEventListener('message', event => wrapper.received.push(event.data));
      wrapper.socket.addEventListener('close', event => wrapper.closes.push(event));
      wrappers.push(wrapper);
      await options.beforeReply?.(wrapper.socket);
      return { ok: true, result: {} };
    },
  });
  return { terminals, frames, wrappers };
}

function dialWrapper(
  terminals: V1Terminals,
  terminalId: string,
  capability: string | null
): Promise<Response> {
  const url = new URL(`https://sandbox-control${V1_TERMINAL_WRAPPER_PATH}${terminalId}`);
  const headers: Record<string, string> =
    capability === null ? {} : { [SANDBOX_TERMINAL_CAPABILITY_HEADER]: capability };
  const response = terminals.upgrade(new Request(url, { headers }), url);
  if (response === null) throw new Error('Expected the wrapper path to be handled');
  return response;
}

async function openClient(terminals: V1Terminals) {
  const url = new URL(`https://sandbox-control${V1_TERMINAL_CLIENT_PATH}${TERMINAL_ID}`);
  const response = await terminals.upgrade(new Request(url), url);
  if (response === undefined || response === null) throw new Error('Expected a response');
  const socket = response.webSocket;
  const received: unknown[] = [];
  const closes: CloseEvent[] = [];
  if (socket !== null) {
    socket.accept();
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('message', event => received.push(event.data));
    socket.addEventListener('close', event => closes.push(event));
  }
  return { response, socket, received, closes };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setTimeout(resolve, 1));
}

function bytes(data: unknown): number[] {
  return Array.from(new Uint8Array(data as ArrayBuffer));
}

describe('V1Terminals', () => {
  it('pairs the client with the dial-back socket and relays both ways until the exit', async () => {
    const { terminals, frames, wrappers } = setup();
    const client = await openClient(terminals);
    expect(client.response.status).toBe(101);
    const connect = frames.find(frame => frame.type === 'sandbox.terminal.connect');
    expect(connect).toMatchObject({ terminalId: TERMINAL_ID });
    expect(wrappers).toHaveLength(1);
    const wrapper = wrappers[0];

    client.socket?.send(new Uint8Array([108, 115, 10]));
    client.socket?.send(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }));
    wrapper.socket.send(new Uint8Array([111, 107]));
    wrapper.socket.send(JSON.stringify({ type: 'exit', exitCode: 0, signal: null }));
    await settle();
    expect(bytes(wrapper.received[0])).toEqual([108, 115, 10]);
    expect(wrapper.received[1]).toBe('{"type":"resize","cols":100,"rows":30}');
    expect(bytes(client.received[0])).toEqual([111, 107]);
    expect(client.received[1]).toBe('{"type":"exit","exitCode":0,"signal":null}');

    wrapper.socket.close(1000, 'Terminal exited');
    await settle();
    expect(client.closes.map(event => event.code)).toEqual([1000]);
  });

  it('keeps the replay and exit when the wrapper closes before the connect reply', async () => {
    const { terminals } = setup({
      beforeReply: async socket => {
        socket.send(new Uint8Array([104, 105, 10]));
        socket.send(JSON.stringify({ type: 'exit', exitCode: 7, signal: null }));
        socket.close(1000, 'Terminal exited');
        // Let the DO observe the wrapper's close before its request reply resolves.
        await new Promise(resolve => setTimeout(resolve, 10));
      },
    });
    const client = await openClient(terminals);
    expect(client.response.status).toBe(101);
    await settle();
    expect(bytes(client.received[0])).toEqual([104, 105, 10]);
    expect(client.received[1]).toBe('{"type":"exit","exitCode":7,"signal":null}');
    expect(client.closes.map(event => event.code)).toEqual([1000]);
  });

  it('closes both sockets and logs the frame limit when a frame is too large', async () => {
    vi.mocked(logControlDiagnostic).mockClear();
    const { terminals, wrappers } = setup();
    const client = await openClient(terminals);
    expect(client.response.status).toBe(101);
    wrappers[0].socket.send(new Uint8Array(SANDBOX_TERMINAL_LIMITS.frameBytes + 1));
    await settle();
    expect(client.closes.map(event => event.code)).toEqual([1009]);
    expect(wrappers[0].closes.map(event => event.code)).toEqual([1009]);
    expect(logControlDiagnostic).toHaveBeenCalledWith(
      'sandbox_v1_terminal_failed',
      { code: 'frame_too_large', side: 'wrapper' },
      'warn'
    );
  });

  it('accepts each capability once, and only the one it issued', async () => {
    let issued: string | null = null;
    const { terminals } = setup({
      connect: frame => {
        if (frame.type === 'sandbox.terminal.connect') issued = frame.capability;
        return null;
      },
    });
    const client = await openClient(terminals);
    expect(client.response.status).toBe(101);
    expect(issued).toMatch(/^[0-9a-f]{64}$/);
    expect((await dialWrapper(terminals, TERMINAL_ID, issued)).status).toBe(401);
    expect((await dialWrapper(terminals, TERMINAL_ID, 'f'.repeat(64))).status).toBe(401);
    expect((await dialWrapper(terminals, TERMINAL_ID, null)).status).toBe(401);
  });

  it('refuses a dial-back with the wrong capability, so the client upgrade fails', async () => {
    const { terminals } = setup({
      connect: () => null,
    });
    const original = terminals.upgrade.bind(terminals);
    // The wrapper presents a capability the DO never issued.
    terminals.upgrade = (request, url) =>
      url.pathname.startsWith(V1_TERMINAL_WRAPPER_PATH)
        ? original(
            new Request(request.url, {
              headers: { [SANDBOX_TERMINAL_CAPABILITY_HEADER]: 'a'.repeat(64) },
            }),
            url
          )
        : original(request, url);
    const client = await openClient(terminals);
    expect(client.response.status).toBe(503);
    expect(client.socket).toBeNull();
  });

  it('replaces an older connection and closes it with 4000', async () => {
    const { terminals, wrappers } = setup();
    const first = await openClient(terminals);
    const second = await openClient(terminals);
    expect(second.response.status).toBe(101);
    await settle();
    expect(first.closes.map(event => event.code)).toEqual([4000]);
    expect(wrappers[0].closes.map(event => event.code)).toEqual([4000]);

    wrappers[1].socket.send(new Uint8Array([1]));
    await settle();
    expect(second.received).toHaveLength(1);
    expect(first.received).toHaveLength(0);
  });

  it('closes a superseded in-flight connect with 4000 instead of a retryable failure', async () => {
    const release = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    let connects = 0;
    const { terminals } = setup({
      beforeConnect: async () => {
        connects += 1;
        if (connects === 1) {
          firstStarted.resolve();
          await release.promise;
        }
      },
    });
    const first = openClient(terminals);
    await firstStarted.promise;
    const second = await openClient(terminals);
    expect(second.response.status).toBe(101);
    release.resolve();
    const firstAnswer = await first;
    expect(firstAnswer.response.status).toBe(409);
    const closed = await connectRefusal(firstAnswer.response);
    expect(closed.status).toBe(101);
    const socket = closed.webSocket;
    if (socket === null) throw new Error('no socket');
    const close = new Promise<CloseEvent>(resolve => socket.addEventListener('close', resolve));
    socket.accept();
    expect((await close).code).toBe(4000);
  });

  it('hangs up the wrapper side when the client leaves', async () => {
    const { terminals, wrappers } = setup();
    const client = await openClient(terminals);
    client.socket?.close(1000, 'bye');
    await settle();
    expect(wrappers[0].closes).toHaveLength(1);
  });

  it.each(['allow', 'revoke'] as const)(
    'relays queued replay and exit before close through the Worker relay when authorization %ss',
    async outcome => {
      const checked = Promise.withResolvers<void>();
      const outcomeGate = Promise.withResolvers<boolean>();
      const { terminals } = setup({
        beforeReply: async socket => {
          socket.send(new Uint8Array([104, 105, 10]));
          socket.send(JSON.stringify({ type: 'exit', exitCode: 7, signal: null }));
          socket.close(1000, 'Terminal exited');
          // Let the DO observe the wrapper's close before its request reply resolves.
          await new Promise(resolve => setTimeout(resolve, 10));
        },
      });
      const url = new URL(`https://sandbox-control${V1_TERMINAL_CLIENT_PATH}${TERMINAL_ID}`);
      const response = await terminals.upgrade(new Request(url), url);
      if (response === undefined || response === null) throw new Error('Expected a response');
      const upstream = response.webSocket;
      if (upstream === null) throw new Error('Expected the paired socket');
      const pair = new WebSocketPair();
      const client = pair[0];
      client.accept();
      client.binaryType = 'arraybuffer';
      const received: unknown[] = [];
      const closed = new Promise<CloseEvent>(resolve => {
        client.addEventListener('close', resolve);
      });
      client.addEventListener('message', event => received.push(event.data));
      relayAuthorized(pair[1], upstream, {
        previewCredential: { exp: Math.floor(Date.now() / 1000) + 3600 },
        revalidate: () => {
          checked.resolve();
          return outcomeGate.promise;
        },
      } as unknown as Pick<V1Auth, 'previewCredential' | 'revalidate'>);

      await checked.promise;
      await settle();
      expect(received).toEqual([]);
      outcomeGate.resolve(outcome === 'allow');
      const closeEvent = await Promise.race([
        closed,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('relay did not close')), 2_000)
        ),
      ]);
      if (outcome === 'allow') {
        expect(closeEvent.code).toBe(1000);
        expect(bytes(received[0])).toEqual([104, 105, 10]);
        expect(received[1]).toBe('{"type":"exit","exitCode":7,"signal":null}');
      } else {
        expect(closeEvent.code).toBe(4001);
        expect(received).toEqual([]);
      }
    }
  );

  it('drains the upstream exit and close code when a client frame waits on authorization', async () => {
    const { terminals, wrappers } = setup();
    const url = new URL(`https://sandbox-control${V1_TERMINAL_CLIENT_PATH}${TERMINAL_ID}`);
    const response = await terminals.upgrade(new Request(url), url);
    if (response === undefined || response === null) throw new Error('Expected a response');
    const upstream = response.webSocket;
    if (upstream === null) throw new Error('Expected the paired socket');
    const pair = new WebSocketPair();
    const client = pair[0];
    client.accept();
    client.binaryType = 'arraybuffer';
    const received: unknown[] = [];
    const closed = new Promise<CloseEvent>(resolve => {
      client.addEventListener('close', resolve);
    });
    client.addEventListener('message', event => received.push(event.data));
    const checked = Promise.withResolvers<void>();
    const outcomeGate = Promise.withResolvers<boolean>();
    relayAuthorized(pair[1], upstream, {
      previewCredential: { exp: Math.floor(Date.now() / 1000) + 3600 },
      revalidate: () => {
        checked.resolve();
        return outcomeGate.promise;
      },
    } as unknown as Pick<V1Auth, 'previewCredential' | 'revalidate'>);

    client.send('resize');
    await checked.promise;
    wrappers[0].socket.send(JSON.stringify({ type: 'exit', exitCode: 7, signal: null }));
    wrappers[0].socket.close(1000, 'Terminal exited');
    await settle();
    expect(received).toEqual([]);

    outcomeGate.resolve(true);
    const closeEvent = await Promise.race([
      closed,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('relay did not close')), 2_000)
      ),
    ]);
    expect(closeEvent.code).toBe(1000);
    expect(received).toEqual(['{"type":"exit","exitCode":7,"signal":null}']);
  });

  it('maps the wrapper refusal to the client answer', async () => {
    const { terminals } = setup({
      connect: () => ({
        ok: false,
        error: { code: 'not_found', message: 'No such terminal', retryable: false },
      }),
    });
    const client = await openClient(terminals);
    expect(client.response.status).toBe(404);
    expect(await client.response.json()).toMatchObject({ code: 'not_found' });
  });

  it.each([
    ['capacity', 429],
    ['workspace_not_ready', 409],
  ] as const)('maps a %s connect refusal to HTTP %i', async (code, status) => {
    const { terminals } = setup({
      connect: () => ({
        ok: false,
        error: { code, message: 'Refused', retryable: true },
      }),
    });
    const client = await openClient(terminals);
    expect(client.response.status).toBe(status);
    expect(await client.response.json()).toMatchObject({ code, retryable: true });
  });

  it('refuses an older wrapper and a sandbox with no wrapper without sending a frame', async () => {
    const old = setup({ supported: false });
    const refused = await openClient(old.terminals);
    expect(refused.response.status).toBe(409);
    expect(await refused.response.json()).toMatchObject({ code: 'terminal_unsupported' });
    expect(
      await old.terminals.create({ terminalId: TERMINAL_ID, cols: 80, rows: 24 })
    ).toMatchObject({ ok: false, error: { code: 'terminal_unsupported' } });
    expect(old.frames).toHaveLength(0);

    const stopped = setup({ supported: null });
    expect((await openClient(stopped.terminals)).response.status).toBe(409);
    expect(stopped.frames).toHaveLength(0);
  });

  it('starts a terminal with the workload environment', async () => {
    const { terminals, frames } = setup();
    await terminals.create({ terminalId: TERMINAL_ID, cols: 80, rows: 24, cwd: 'src' });
    expect(frames).toEqual([
      expect.objectContaining({
        type: 'sandbox.terminal.create',
        terminalId: TERMINAL_ID,
        cols: 80,
        rows: 24,
        cwd: 'src',
        env: { SECRET_PLACEHOLDER: 'placeholder' },
      }),
    ]);
  });
});

describe('Sandbox v1 terminal dial-back route', () => {
  const sandboxId = 'sbx_terminal_route';
  const terminalPath = `/sandbox-v1-terminal/${sandboxId}/${TERMINAL_ID}`;

  async function launchCredential(forSandbox: string): Promise<string> {
    const secret = await resolveSecret(env.NEXTAUTH_SECRET);
    if (!secret) throw new Error('Test signing secret unavailable');
    return mintSandboxLaunchCredential(
      {
        sandboxId: forSandbox,
        allocationId: '00000000-0000-4000-8000-000000000002',
        credential: 'c'.repeat(64),
      },
      secret
    );
  }

  function dial(authorization: string | null, capability: string | null): Promise<Response> {
    const headers: Record<string, string> = { Upgrade: 'websocket' };
    if (authorization !== null) headers.Authorization = authorization;
    if (capability !== null) headers[SANDBOX_TERMINAL_CAPABILITY_HEADER] = capability;
    return SELF.fetch(`http://worker.test${terminalPath}`, { headers });
  }

  it('refuses a dial-back without a launch credential for this sandbox', async () => {
    const capability = 'a'.repeat(64);
    expect((await dial(null, capability)).status).toBe(401);
    expect((await dial(`Bearer ${capability}`, capability)).status).toBe(403);
    const other = await launchCredential('sbx_other');
    expect((await dial(`Bearer ${other}`, capability)).status).toBe(403);
  });

  it('passes a verified dial-back to the Sandbox DO, which checks the capability', async () => {
    const launch = await launchCredential(sandboxId);
    expect((await dial(`Bearer ${launch}`, null)).status).toBe(404);
    // No connect is waiting for this terminal, so the DO refuses the capability.
    expect((await dial(`Bearer ${launch}`, 'a'.repeat(64))).status).toBe(401);
  });
});

describe('Sandbox v1 terminal connect refusal', () => {
  it('tells the client that a terminal that is gone is not found', async () => {
    const response = await connectRefusal(
      Response.json({ code: 'not_found', message: 'No such terminal' }, { status: 404 })
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (socket === null) throw new Error('no socket');
    const closed = new Promise<CloseEvent>(resolve => socket.addEventListener('close', resolve));
    socket.accept();
    expect((await closed).code).toBe(4004);
  });

  it('keeps any other refusal an HTTP error the client may retry', async () => {
    const refused = connectRefusal(
      Response.json(
        { code: 'sandbox_not_running', message: 'The sandbox is not running', retryable: true },
        { status: 409 }
      )
    );
    await expect(refused).rejects.toBeInstanceOf(V1Failure);
    await expect(refused).rejects.toMatchObject({ status: 409 });
  });
});
