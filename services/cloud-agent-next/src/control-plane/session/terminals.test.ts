import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AllocationKind } from '../../control-plane/sandbox/allocation.js';
import { parseSessionMetadata } from '../../persistence/session-metadata.js';
import type { ControlPlaneControlResult } from '../../shared/control-plane-protocol.js';
import {
  SANDBOX_STATUS_DETAIL_MESSAGES,
  type SandboxStatusSnapshot,
} from '../../shared/sandbox-status.js';
import { createControlPlaneTerminals } from './terminals.js';

const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const SANDBOX_ID = 'ses-11111111111141118111111111111111';
const DIRECTORY = '/workspace/terminal';
const CURRENT_WRAPPER = 'wr_current';

function fakeStorage() {
  const values = new Map<string, unknown>();
  const storage = {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      return structuredClone(values.get(key)) as T | undefined;
    },
    async put<T>(key: string, value: T): Promise<void> {
      values.set(key, structuredClone(value));
    },
    async delete(keys: string | string[]): Promise<void> {
      for (const key of Array.isArray(keys) ? keys : [keys]) values.delete(key);
    },
    async list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>> {
      const listed = new Map<string, T>();
      for (const [key, value] of values) {
        if (!options?.prefix || key.startsWith(options.prefix)) {
          listed.set(key, structuredClone(value) as T);
        }
      }
      return listed;
    },
  };
  return { storage, values };
}

function metadata(overrides: { createdOnPlatform?: string; worktreeId?: string } = {}) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: SESSION_ID,
      userId: 'user_1',
      createdOnPlatform: overrides.createdOnPlatform ?? 'cloud-agent-web',
    },
    auth: { kiloSessionId: 'kilo_session_1' },
    agent: { mode: 'code', model: 'test-model' },
    workspace: {
      sandboxId: SANDBOX_ID,
      sandboxProvider: 'cloudflare',
      ...(overrides.worktreeId ? { worktreeId: overrides.worktreeId } : {}),
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

function pty(id: string) {
  return {
    id,
    title: 'Terminal',
    command: '/bin/sh',
    args: [],
    cwd: DIRECTORY,
    status: 'running' as const,
    pid: 1,
  };
}

function sandboxStatus(status: 'active' | 'sleeping'): SandboxStatusSnapshot {
  return {
    status,
    provider: 'Cloudflare',
    observedAt: 1,
    detailCode: status === 'sleeping' ? 'sandbox_stopped' : 'sandbox_ready',
    inactivityTimeoutMs: 600_000,
    estimatedSleepAt: null,
  };
}

function record(wrapperId: string, ptyId: string) {
  return {
    ptyId,
    ownerId: 'user_1',
    sessionId: SESSION_ID,
    kiloSessionId: 'kilo_session_1',
    directory: DIRECTORY,
    sandboxId: SANDBOX_ID,
    wrapperId,
    state: 'running',
  };
}

const BRIDGE_GENERATION = '1f0c6d9a-2b3c-4d5e-8f90-123456789abc';

type FakeSocket = {
  readyState: number;
  close: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  serializeAttachment: (value: unknown) => void;
  deserializeAttachment: () => unknown;
  tags: string[];
};

function socket(tags: string[], attachment: unknown): FakeSocket {
  let current = attachment;
  const fake: FakeSocket = {
    readyState: 1,
    close: vi.fn(() => {
      fake.readyState = 3;
    }),
    send: vi.fn(),
    serializeAttachment: (value: unknown) => {
      current = value;
    },
    deserializeAttachment: () => current,
    tags,
  };
  return fake;
}

function fakeState(
  values: Map<string, unknown>,
  sockets: FakeSocket[],
  putFailure?: (key: string) => boolean
): DurableObjectState {
  return {
    storage: {
      async get<T = unknown>(key: string): Promise<T | undefined> {
        return structuredClone(values.get(key)) as T | undefined;
      },
      async put<T = unknown>(key: string, value: T): Promise<void> {
        if (putFailure?.(key)) throw new Error('storage unavailable');
        values.set(key, structuredClone(value));
      },
      async delete(keys: string | string[]): Promise<void> {
        for (const key of Array.isArray(keys) ? keys : [keys]) values.delete(key);
      },
      async list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>> {
        const listed = new Map<string, T>();
        for (const [key, value] of values) {
          if (!options?.prefix || key.startsWith(options.prefix)) {
            listed.set(key, structuredClone(value) as T);
          }
        }
        return listed;
      },
    },
    getWebSockets: (tag: string) =>
      tag === undefined ? sockets : sockets.filter(candidate => candidate.tags.includes(tag)),
    waitUntil: (promise: Promise<unknown>) => {
      void promise.catch(() => undefined);
    },
  } as unknown as DurableObjectState;
}

function fixture(
  overrides: {
    isRouteReady?: boolean;
    getWrapperId?: () => Promise<string | undefined>;
    getSandboxStatus?: () => Promise<SandboxStatusSnapshot>;
    getAllocationState?: () => Promise<{
      kind: AllocationKind;
      wrapperId?: string | null;
      unconfirmedProviderRef?: string | null;
    } | null>;
    sockets?: FakeSocket[];
    metadata?: ReturnType<typeof metadata>;
    putFailure?: (key: string) => boolean;
  } = {}
) {
  const { values } = fakeStorage();
  const request = vi.fn(async (): Promise<ControlPlaneControlResult> => ({
    ok: true,
    result: { pty: pty('pty_new') },
  }));
  const getWrapperId = vi.fn(overrides.getWrapperId ?? (async () => CURRENT_WRAPPER));
  const checkAccess = vi.fn(async (): Promise<'allowed' | 'denied' | 'unavailable'> => 'allowed');
  const readAllocationState = async () => {
    const state = overrides.getAllocationState
      ? await overrides.getAllocationState()
      : { kind: 'connected' as const, wrapperId: null };
    return state === null ? null : { wrapperId: null, ...state };
  };
  const terminals = createControlPlaneTerminals({
    state: fakeState(values, overrides.sockets ?? [], overrides.putFailure),
    sessionId: SESSION_ID,
    getMetadata: () => overrides.metadata ?? metadata(),
    getDirectory: () => DIRECTORY,
    getWrapperId,
    isRouteReady: () => overrides.isRouteReady ?? true,
    getSandboxStatus: overrides.getSandboxStatus ?? (async () => sandboxStatus('active')),
    getAllocationState: readAllocationState,
    checkAccess,
    scheduleAuthorization: async () => undefined,
    request,
  });
  return { terminals, values, request, checkAccess, getWrapperId };
}

describe('V2 control-plane terminals projection', () => {
  afterEach(() => vi.useRealTimers());

  it('does not report an existing PTY as ended when the wrapper is unavailable', async () => {
    const { terminals, values } = fixture({ getWrapperId: async () => undefined });
    values.set('control_terminal:pty_existing', record(CURRENT_WRAPPER, 'pty_existing'));

    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const response = await terminals.handleBrowserUpgrade(
        new Request('https://control.test/terminal/browser?ptyId=pty_existing', {
          headers: { Upgrade: 'websocket' },
        })
      );
      expect(response.status).toBe(503);
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'cloud_agent_terminal_bridge_failure',
          code: 'wrapper_unavailable',
          statusCode: 503,
        })
      );
    } finally {
      log.mockRestore();
    }
  });

  it('reports a sleeping sandbox without forwarding a terminal request', async () => {
    const { terminals, request } = fixture({
      isRouteReady: false,
      getSandboxStatus: async () => sandboxStatus('sleeping'),
    });

    await expect(
      terminals.create({ operationId: '66666666-6666-4666-8666-666666666666' })
    ).resolves.toEqual({
      success: false,
      error: SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped,
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('keeps the workspace message for a sandbox that is not asleep', async () => {
    const { terminals, request } = fixture({
      isRouteReady: false,
      getSandboxStatus: async () => sandboxStatus('active'),
    });

    await expect(
      terminals.create({ operationId: '77777777-7777-4777-8777-777777777777' })
    ).resolves.toEqual({
      success: false,
      error: 'Terminal unavailable until the workspace is prepared',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['desktop', 'agent-manager'])(
    'allows terminals for an inherited %s hosted worktree session',
    async createdOnPlatform => {
      const { terminals, request } = fixture({
        metadata: metadata({
          createdOnPlatform,
          worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        }),
      });

      await expect(
        terminals.create({ operationId: '99999999-9999-4999-8999-999999999999' })
      ).resolves.toMatchObject({ success: true });
      expect(request).toHaveBeenCalledOnce();
    }
  );

  it('denies terminals for a native desktop session without a hosted worktree', async () => {
    const { terminals, request } = fixture({
      metadata: metadata({ createdOnPlatform: 'desktop' }),
    });

    await expect(
      terminals.create({ operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
    ).resolves.toEqual({
      success: false,
      error:
        'Terminal access denied: terminals are only available for interactive Cloud Agent sessions',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('surfaces a real terminal RPC failure instead of the workspace message', async () => {
    const { terminals, request } = fixture();
    request.mockRejectedValueOnce(new Error('PTY allocation failed'));

    await expect(
      terminals.create({ operationId: '88888888-8888-4888-8888-888888888888' })
    ).resolves.toEqual({ success: false, error: 'PTY allocation failed' });
  });

  it('checks existing terminal records that have no authorization lease', async () => {
    const { terminals, values, request, checkAccess } = fixture();
    values.set('control_terminal:pty_existing', record(CURRENT_WRAPPER, 'pty_existing'));
    checkAccess.mockResolvedValue('denied');
    request.mockResolvedValue({ ok: true, result: { success: true } });
    expect(await terminals.nextAuthorizationCheckAt()).not.toBeNull();
    await terminals.maintainAuthorization();
    expect(values.get('control_terminal:pty_existing')).toMatchObject({ state: 'ended' });
    expect(await terminals.nextAuthorizationCheckAt()).toBeNull();
    expect(request).toHaveBeenCalledWith(
      SANDBOX_ID,
      expect.objectContaining({ operation: 'close' })
    );
  });
  it('schedules cleanup after a wrapper outage without another terminal operation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { terminals, values, request, getWrapperId } = fixture();
    values.set('control_terminal:pty_existing', record(CURRENT_WRAPPER, 'pty_existing'));
    getWrapperId.mockResolvedValue(undefined);
    await terminals.revoke();
    expect(values.get('control_terminal:pty_existing')).toMatchObject({ state: 'ended' });
    expect(request).not.toHaveBeenCalled();
    expect(await terminals.nextAuthorizationCheckAt()).toBe(1_030_000);
    await vi.advanceTimersByTimeAsync(30_000);
    await terminals.maintainAuthorization();
    expect(await terminals.nextAuthorizationCheckAt()).toBe(1_060_000);
    getWrapperId.mockResolvedValue(CURRENT_WRAPPER);
    request.mockResolvedValue({ ok: true, result: { success: true } });
    await vi.advanceTimersByTimeAsync(30_000);
    await terminals.maintainAuthorization();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      SANDBOX_ID,
      expect.objectContaining({ operation: 'close' })
    );
    expect(await terminals.nextAuthorizationCheckAt()).toBeNull();
  });
  it('closes a PTY whose creation finishes after revocation', async () => {
    const { terminals, values, request, checkAccess } = fixture();
    const response = Promise.withResolvers<ControlPlaneControlResult>();
    request
      .mockImplementationOnce(() => response.promise)
      .mockResolvedValue({ ok: true, result: { success: true } });
    const creation = terminals.create({ operationId: crypto.randomUUID() });
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    checkAccess.mockResolvedValue('denied');
    await terminals.revoke();
    response.resolve({ ok: true, result: { pty: pty('pty_late') } });
    expect(await creation).toMatchObject({ success: false });
    expect(values.get('control_terminal:pty_late')).toBeUndefined();
    expect(request).toHaveBeenLastCalledWith(
      SANDBOX_ID,
      expect.objectContaining({
        operation: 'close',
        payload: { ptyId: 'pty_late' },
      })
    );
  });
  it('ends running records and clears completions for a replaced wrapper', async () => {
    const { terminals, values, request } = fixture();
    const operationId = '44444444-4444-4444-8444-444444444444';
    values.set(`control_terminal:pty_stale`, record('wr_replaced', 'pty_stale'));
    values.set(`control_terminal_operation:${operationId}`, {
      operationId,
      record: record('wr_replaced', 'pty_stale'),
      result: { pty: pty('pty_stale') },
    });

    await expect(
      terminals.create({ operationId: '55555555-5555-4555-8555-555555555555' })
    ).resolves.toMatchObject({ success: true });
    expect(request).toHaveBeenCalledOnce();

    expect(values.get(`control_terminal:pty_stale`)).toMatchObject({ state: 'ended' });
    expect(values.get(`control_terminal_operation:${operationId}`)).toBeUndefined();
    expect(values.get(`control_terminal:pty_new`)).toMatchObject({
      wrapperId: CURRENT_WRAPPER,
      state: 'running',
    });
  });

  it('stores the terminal record before the creation completes', async () => {
    const { terminals, values, request } = fixture({
      putFailure: key => key === 'control_terminal:pty_new',
    });

    await expect(
      terminals.create({ operationId: '11111111-1111-4111-8111-111111111111' })
    ).resolves.toEqual({ success: false, error: 'storage unavailable' });

    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(2, SANDBOX_ID, {
      operation: 'close',
      session: { sessionId: SESSION_ID, kiloSessionId: 'kilo_session_1', directory: DIRECTORY },
      payload: { ptyId: 'pty_new' },
    });
    expect([...values.keys()].filter(key => key.startsWith('control_terminal'))).toEqual([]);
  });

  it('deletes a terminal record the creation could not finish', async () => {
    const operationId = '22222222-2222-4222-8222-222222222222';
    const { terminals, values, request } = fixture({
      putFailure: key => key === `control_terminal_operation:${operationId}`,
    });

    await expect(terminals.create({ operationId })).resolves.toEqual({
      success: false,
      error: 'storage unavailable',
    });

    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(2, SANDBOX_ID, {
      operation: 'close',
      session: { sessionId: SESSION_ID, kiloSessionId: 'kilo_session_1', directory: DIRECTORY },
      payload: { ptyId: 'pty_new' },
    });
    expect(
      [...values.keys()].filter(
        key => key.startsWith('control_terminal') || key.startsWith('control_terminal_operation')
      )
    ).toEqual([]);
  });

  it('ends a record that already existed when the creation write fails', async () => {
    const operationId = '33333333-3333-4333-8333-333333333333';
    const { terminals, values, request } = fixture({
      putFailure: key => key === `control_terminal_operation:${operationId}`,
    });
    values.set('control_terminal:pty_new', record(CURRENT_WRAPPER, 'pty_new'));

    await expect(terminals.create({ operationId })).resolves.toEqual({
      success: false,
      error: 'storage unavailable',
    });

    expect(request).toHaveBeenNthCalledWith(2, SANDBOX_ID, {
      operation: 'close',
      session: { sessionId: SESSION_ID, kiloSessionId: 'kilo_session_1', directory: DIRECTORY },
      payload: { ptyId: 'pty_new' },
    });
    // The shell is closed, so its record may not stay running.
    expect(values.get('control_terminal:pty_new')).toMatchObject({ state: 'ended' });
    expect(values.get(`control_terminal_operation:${operationId}`)).toBeUndefined();
  });

  it('closes browser terminal sockets and leaves wrapper sockets open', () => {
    const browser = socket(['terminal', 'terminal:browser:pty_1'], {
      role: 'browser',
      ptyId: 'pty_1',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
      capabilityHash: 'a'.repeat(64),
      capabilityExpiresAt: Date.now() + 30_000,
    });
    const otherBrowser = socket(['terminal', 'terminal:browser:pty_2'], {
      role: 'browser',
      ptyId: 'pty_2',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
    });
    const wrapperSocket = socket(['terminal', 'terminal:wrapper:pty_1'], {
      role: 'wrapper',
      ptyId: 'pty_1',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
    });
    const { terminals } = fixture({ sockets: [browser, otherBrowser, wrapperSocket] });

    expect(terminals.closeBrowserSockets(1000, 'session access revoked')).toBe(2);

    expect(browser.close).toHaveBeenCalledWith(1000, 'session access revoked');
    expect(otherBrowser.close).toHaveBeenCalledWith(1000, 'session access revoked');
    expect(wrapperSocket.close).not.toHaveBeenCalled();
    expect(browser.deserializeAttachment() as Record<string, unknown>).not.toHaveProperty(
      'capabilityHash'
    );
  });

  it('keeps a running terminal and its sockets open while access is unavailable', async () => {
    const browser = socket(['terminal', 'terminal:browser:pty_1'], {
      role: 'browser',
      ptyId: 'pty_1',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
    });
    const wrapperSocket = socket(['terminal', 'terminal:wrapper:pty_1'], {
      role: 'wrapper',
      ptyId: 'pty_1',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
    });
    const { terminals, values, checkAccess, request } = fixture({
      sockets: [browser, wrapperSocket],
    });
    values.set('control_terminal:pty_1', record(CURRENT_WRAPPER, 'pty_1'));
    checkAccess.mockResolvedValue('unavailable');

    // A new terminal is reported as temporarily unavailable, not denied.
    await expect(
      terminals.create({ operationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' })
    ).resolves.toEqual({
      success: false,
      error: 'Terminal access is temporarily unavailable',
    });
    expect(request).not.toHaveBeenCalled();
    expect(values.get('control_terminal:pty_1')).toMatchObject({ state: 'running' });

    // Input is blocked, but neither socket nor the PTY is closed.
    await terminals.handleMessage(browser as unknown as WebSocket, 'synthetic input');
    expect(wrapperSocket.send).not.toHaveBeenCalled();
    expect(browser.close).not.toHaveBeenCalled();
    expect(wrapperSocket.close).not.toHaveBeenCalled();
    expect(values.get('control_terminal:pty_1')).toMatchObject({ state: 'running' });
  });

  it('forwards input again after an unavailable check recovers', async () => {
    vi.useFakeTimers();
    const browser = socket(['terminal', 'terminal:browser:pty_1'], {
      role: 'browser',
      ptyId: 'pty_1',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
    });
    const wrapperSocket = socket(['terminal', 'terminal:wrapper:pty_1'], {
      role: 'wrapper',
      ptyId: 'pty_1',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
    });
    const { terminals, checkAccess } = fixture({ sockets: [browser, wrapperSocket] });
    checkAccess.mockResolvedValueOnce('unavailable').mockResolvedValue('allowed');

    await terminals.handleMessage(browser as unknown as WebSocket, 'blocked input');
    expect(wrapperSocket.send).not.toHaveBeenCalled();
    expect(browser.close).not.toHaveBeenCalled();
    expect(wrapperSocket.close).not.toHaveBeenCalled();

    // The retry marker blocks further frames until its deadline.
    await terminals.handleMessage(browser as unknown as WebSocket, 'blocked input');
    expect(wrapperSocket.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    await terminals.handleMessage(browser as unknown as WebSocket, 'recovered input');
    expect(wrapperSocket.send).toHaveBeenCalledExactlyOnceWith('recovered input');
  });

  it('revokes a running terminal when access is denied', async () => {
    const browser = socket(['terminal', 'terminal:browser:pty_1'], {
      role: 'browser',
      ptyId: 'pty_1',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
    });
    const { terminals, values, checkAccess, request } = fixture({ sockets: [browser] });
    values.set('control_terminal:pty_1', record(CURRENT_WRAPPER, 'pty_1'));
    request.mockResolvedValue({ ok: true, result: { success: true } });
    checkAccess.mockResolvedValue('denied');

    await terminals.handleMessage(browser as unknown as WebSocket, 'synthetic input');

    expect(values.get('control_terminal:pty_1')).toMatchObject({ state: 'ended' });
    expect(browser.close).toHaveBeenCalled();
  });
});

function terminalSockets(ptyId: string, wrapperId: string) {
  const attachment = {
    ptyId,
    bridgeGeneration: BRIDGE_GENERATION,
    wrapperInstanceId: wrapperId,
  };
  return [
    socket(['terminal', `terminal:browser:${ptyId}`], { role: 'browser', ...attachment }),
    socket(['terminal', `terminal:wrapper:${ptyId}`], { role: 'wrapper', ...attachment }),
  ];
}

describe('V2 control-plane terminal reconciliation', () => {
  it('ends stale records and closes their sockets when the sandbox is stopped', async () => {
    const [browser, wrapperSocket] = terminalSockets('pty_1', CURRENT_WRAPPER);
    const { terminals, values } = fixture({
      sockets: [browser, wrapperSocket],
      getAllocationState: async () => ({ kind: 'stopped' }),
    });
    values.set('control_terminal:pty_1', record(CURRENT_WRAPPER, 'pty_1'));
    // The lease is still unexpired: only closing the sockets stops forwarding.
    expect(await terminals.nextAuthorizationCheckAt()).not.toBeNull();

    await terminals.maintainAuthorization();

    expect(values.get('control_terminal:pty_1')).toMatchObject({ state: 'ended' });
    expect(browser.close).toHaveBeenCalled();
    expect(wrapperSocket.close).toHaveBeenCalled();
    expect(await terminals.nextAuthorizationCheckAt()).toBeNull();
    // A closed socket cannot forward even though the lease record survives.
    browser.readyState = 3;
    await terminals.handleMessage(browser as unknown as WebSocket, 'late input');
    expect(wrapperSocket.send).not.toHaveBeenCalled();
  });

  it('ends only the replaced wrapper records while the allocation is connected', async () => {
    const [oldBrowser] = terminalSockets('pty_old', 'wr_old');
    const [newBrowser] = terminalSockets('pty_new', CURRENT_WRAPPER);
    const { terminals, values } = fixture({
      sockets: [oldBrowser, newBrowser],
      getAllocationState: async () => ({ kind: 'connected', wrapperId: CURRENT_WRAPPER }),
    });
    values.set('control_terminal:pty_old', record('wr_old', 'pty_old'));
    values.set('control_terminal:pty_new', record(CURRENT_WRAPPER, 'pty_new'));

    await terminals.maintainAuthorization();

    expect(values.get('control_terminal:pty_old')).toMatchObject({ state: 'ended' });
    expect(oldBrowser.close).toHaveBeenCalled();
    expect(values.get('control_terminal:pty_new')).toMatchObject({ state: 'running' });
    expect(newBrowser.close).not.toHaveBeenCalled();
    expect(await terminals.nextAuthorizationCheckAt()).not.toBeNull();
  });

  it('treats a logical stop as stopped even when the provider stop is unconfirmed', async () => {
    const [browser] = terminalSockets('pty_1', CURRENT_WRAPPER);
    const { terminals, values } = fixture({
      sockets: [browser],
      getAllocationState: async () => ({
        kind: 'stopped',
        unconfirmedProviderRef: 'mem_unconfirmed',
      }),
    });
    values.set('control_terminal:pty_1', record(CURRENT_WRAPPER, 'pty_1'));

    await terminals.maintainAuthorization();

    expect(values.get('control_terminal:pty_1')).toMatchObject({ state: 'ended' });
    expect(await terminals.nextAuthorizationCheckAt()).toBeNull();
  });

  it.each([
    ['disconnected', async () => ({ kind: 'disconnected' as const })],
    ['stopping', async () => ({ kind: 'stopping' as const })],
    ['unreadable', async () => null],
    [
      'failed read',
      async (): Promise<{ kind: AllocationKind } | null> => {
        throw new Error('sandbox read failed');
      },
    ],
  ])('preserves live records when the sandbox is %s', async (_name, getAllocationState) => {
    const [browser] = terminalSockets('pty_1', CURRENT_WRAPPER);
    const { terminals, values, checkAccess } = fixture({ sockets: [browser], getAllocationState });
    values.set('control_terminal:pty_1', record(CURRENT_WRAPPER, 'pty_1'));
    checkAccess.mockResolvedValue('allowed');

    await terminals.maintainAuthorization();

    expect(values.get('control_terminal:pty_1')).toMatchObject({ state: 'running' });
    expect(browser.close).not.toHaveBeenCalled();
    expect(await terminals.nextAuthorizationCheckAt()).not.toBeNull();
  });

  it('ends only the candidates that existed before the sandbox read', async () => {
    const { terminals, values } = fixture({
      getAllocationState: async () => {
        // A terminal created while the cross-DO read is in flight is not a candidate.
        values.set('control_terminal:pty_new', record(CURRENT_WRAPPER, 'pty_new'));
        return { kind: 'stopped' };
      },
    });
    values.set('control_terminal:pty_old', record(CURRENT_WRAPPER, 'pty_old'));

    await terminals.maintainAuthorization();

    expect(values.get('control_terminal:pty_old')).toMatchObject({ state: 'ended' });
    expect(values.get('control_terminal:pty_new')).toMatchObject({ state: 'running' });
  });

  it('closes only the sockets that match both the PTY and the stale wrapper', async () => {
    const [stale] = terminalSockets('pty_old', CURRENT_WRAPPER);
    const [samePtyOtherWrapper] = terminalSockets('pty_old', 'wr_replacement');
    const [otherPtySameWrapper] = terminalSockets('pty_new', CURRENT_WRAPPER);
    const { terminals, values } = fixture({
      sockets: [stale, samePtyOtherWrapper, otherPtySameWrapper],
      getAllocationState: async () => {
        values.set('control_terminal:pty_new', record(CURRENT_WRAPPER, 'pty_new'));
        return { kind: 'stopped' };
      },
    });
    values.set('control_terminal:pty_old', record(CURRENT_WRAPPER, 'pty_old'));

    await terminals.maintainAuthorization();

    expect(stale.close).toHaveBeenCalled();
    expect(samePtyOtherWrapper.close).not.toHaveBeenCalled();
    expect(otherPtySameWrapper.close).not.toHaveBeenCalled();
  });

  it('keeps an independent revocation retry scheduled after reconciling', async () => {
    const { terminals, values, getWrapperId } = fixture({
      getAllocationState: async () => ({ kind: 'stopped' }),
    });
    values.set('control_terminal:pty_1', record(CURRENT_WRAPPER, 'pty_1'));
    getWrapperId.mockResolvedValue(undefined);
    await terminals.revoke();
    expect(await terminals.nextAuthorizationCheckAt()).not.toBeNull();

    await terminals.maintainAuthorization();

    expect(await terminals.nextAuthorizationCheckAt()).not.toBeNull();
  });
});
