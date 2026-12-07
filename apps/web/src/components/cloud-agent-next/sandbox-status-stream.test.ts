import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { WebSocketManagerConfig } from '@/lib/cloud-agent-next/websocket-manager';
import type * as WebSocketManager from '@/lib/cloud-agent-next/websocket-manager';
import type * as SandboxStatusStream from './sandbox-status-stream';

jest.mock('@/lib/cloud-agent-next/websocket-manager', () => ({
  createWebSocketManager: jest.fn(),
}));
const { createWebSocketManager } = jest.requireMock<typeof WebSocketManager>(
  '@/lib/cloud-agent-next/websocket-manager'
);
const { subscribeSandboxStatus } =
  jest.requireActual<typeof SandboxStatusStream>('./sandbox-status-stream');
const createManager = jest.mocked(createWebSocketManager);
const snapshot = {
  status: 'active',
  provider: 'Cloudflare',
  observedAt: 1,
  detailCode: 'sandbox_ready',
  inactivityTimeoutMs: 300_000,
  estimatedSleepAt: 300_001,
};

describe('sandbox status subscription', () => {
  let config: WebSocketManagerConfig;
  const connect = jest.fn();
  const disconnect = jest.fn();
  const getTicket = jest.fn<() => Promise<{ ticket: string; expiresAt: number }>>();
  const onSnapshot = jest.fn();
  const onDisconnected = jest.fn();
  const onStreamFailure = jest.fn();
  const subscribe = () =>
    subscribeSandboxStatus({
      baseUrl: 'wss://worker.test',
      sessionId: 'workspace_test',
      getTicket,
      onSnapshot,
      onDisconnected,
      onStreamFailure,
    });
  const frame = (data: unknown = snapshot) => ({
    eventId: 0,
    executionId: '',
    sessionId: 'workspace_test',
    streamEventType: 'cloud.sandbox.status',
    timestamp: new Date().toISOString(),
    data,
  });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    getTicket.mockResolvedValue({ ticket: 'single-use-ticket', expiresAt: 100 });
    createManager.mockImplementation(value => {
      config = value;
      return { connect, disconnect, getState: () => ({ status: 'disconnected' }) };
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('requests the authorized status-only route and accepts only validated session snapshots', async () => {
    const dispose = subscribe();
    await Promise.resolve();
    expect(config.url).toBe(
      'wss://worker.test/stream?cloudAgentSessionId=workspace_test&sandboxStatus=true'
    );
    expect(config.singleUseTicket).toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);
    config.onEvent({ ...frame(), sessionId: 'other' });
    config.onEvent({ ...frame(), streamEventType: 'kilocode' });
    expect(onSnapshot).not.toHaveBeenCalled();
    config.onEvent(frame());
    expect(onSnapshot).toHaveBeenCalledWith(snapshot);
    config.onEvent(frame({ ...snapshot, status: 'not-a-status' }));
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('uses the refresh ticket source for reconnects instead of another initial request', async () => {
    const refreshTicket = jest.fn<() => Promise<{ ticket: string }>>();
    refreshTicket.mockResolvedValue({ ticket: 'fresh-ticket' });
    const dispose = subscribeSandboxStatus({
      baseUrl: 'wss://worker.test',
      sessionId: 'workspace_test',
      getTicket,
      refreshTicket,
      onSnapshot,
      onDisconnected,
      onStreamFailure,
    });
    await Promise.resolve();
    expect(getTicket).toHaveBeenCalledTimes(1);

    const refreshed = await config.onRefreshTicket?.();

    expect(refreshed).toBe('fresh-ticket');
    expect(refreshTicket).toHaveBeenCalledTimes(1);
    expect(getTicket).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('invalidates current evidence on disconnect and requires a new snapshot after reconnect', async () => {
    const dispose = subscribe();
    await Promise.resolve();
    config.onEvent(frame());
    config.onStateChange({ status: 'reconnecting', lastEventId: 0, attempt: 1 });
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    config.onStateChange({ status: 'connected', executionId: '' });
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    config.onEvent(
      frame({
        ...snapshot,
        status: 'sleeping',
        detailCode: 'sandbox_stopped',
        estimatedSleepAt: null,
      })
    );
    expect(onSnapshot).toHaveBeenCalledTimes(2);
    const refreshedTicket = await config.onRefreshTicket?.();
    expect(refreshedTicket).toBe('single-use-ticket');
    expect(getTicket).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('forwards capture and invalidation updates without a lifecycle change', async () => {
    const dispose = subscribe();
    await Promise.resolve();
    const captured = { ...snapshot, workspaceSnapshot: { capturedAt: 0 } };
    config.onEvent(frame(captured));
    expect(onSnapshot).toHaveBeenLastCalledWith(captured);
    config.onEvent(frame(snapshot));
    expect(onSnapshot).toHaveBeenLastCalledWith(snapshot);
    expect(onSnapshot).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('ignores callbacks and pending tickets after switching sessions or pausing', async () => {
    const dispose = subscribe();
    await Promise.resolve();
    dispose();
    config.onEvent(frame());
    config.onStateChange({ status: 'disconnected' });
    expect(onSnapshot).not.toHaveBeenCalled();
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledTimes(1);
    const ticket = Promise.withResolvers<{ ticket: string; expiresAt: number }>();
    getTicket.mockReturnValue(ticket.promise);
    const stop = subscribe();
    stop();
    ticket.resolve({ ticket: 'late-ticket', expiresAt: 100 });
    await Promise.resolve();
    expect(createManager).toHaveBeenCalledTimes(1);
  });

  it('reports a terminal stream failure once with a stable code', async () => {
    const dispose = subscribe();
    await Promise.resolve();
    config.onStateChange({
      status: 'error',
      error: 'Max reconnection attempts exceeded',
      retryable: false,
      code: 'handshake_exhausted',
    });
    config.onStateChange({
      status: 'error',
      error: 'Max reconnection attempts exceeded',
      retryable: false,
      code: 'handshake_exhausted',
    });
    expect(onStreamFailure).toHaveBeenCalledTimes(1);
    expect(onStreamFailure).toHaveBeenCalledWith('handshake_exhausted');
    dispose();
  });

  it('does not report a failure without a stable code', async () => {
    const dispose = subscribe();
    await Promise.resolve();
    config.onStateChange({
      status: 'error',
      error: 'Authentication failed after ticket refresh. Check server configuration.',
      retryable: false,
    });
    expect(onStreamFailure).not.toHaveBeenCalled();
    dispose();
  });

  it('does not present cached status when ticket acquisition fails', async () => {
    getTicket.mockRejectedValue(new Error('Unauthorized'));
    const dispose = subscribe();
    await Promise.resolve();
    await Promise.resolve();
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(createManager).not.toHaveBeenCalled();
    dispose();
  });

  it.each([401, 403])('stops retrying after a %i refusal', async status => {
    getTicket.mockRejectedValue(Object.assign(new Error('refused'), { retryable: false, status }));
    const dispose = subscribe();
    await Promise.resolve();
    await Promise.resolve();
    expect(onDisconnected).toHaveBeenCalledWith({ kind: 'refused', status });
    await jest.advanceTimersByTimeAsync(120_000);
    expect(getTicket).toHaveBeenCalledTimes(1);
    expect(createManager).not.toHaveBeenCalled();
    dispose();
  });

  it.each([401, 403])(
    'reports a %i refusal from a ticket refresh on a live connection',
    async status => {
      const dispose = subscribe();
      await Promise.resolve();
      config.onEvent(frame());
      expect(onSnapshot).toHaveBeenCalledWith(snapshot);

      const refused = Object.assign(new Error('refused'), { retryable: false, status });
      getTicket.mockRejectedValueOnce(refused);
      config.onStateChange({ status: 'refreshing_ticket' });
      await expect(config.onRefreshTicket?.()).rejects.toBe(refused);
      expect(onDisconnected).toHaveBeenLastCalledWith({ kind: 'refused', status });

      config.onStateChange({
        status: 'error',
        error: 'Failed to refresh authentication ticket',
        retryable: false,
      });
      expect(onDisconnected).toHaveBeenLastCalledWith({ kind: 'refused', status });
      dispose();
    }
  );

  it('connects a fresh observation after a refusal', async () => {
    getTicket.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), { retryable: false, status: 401 })
    );
    const stopFirst = subscribe();
    await Promise.resolve();
    await Promise.resolve();
    expect(onDisconnected).toHaveBeenCalledWith({ kind: 'refused', status: 401 });
    stopFirst();

    getTicket.mockResolvedValue({ ticket: 'fresh-ticket', expiresAt: 100 });
    const stopSecond = subscribe();
    await Promise.resolve();
    await Promise.resolve();

    expect(config.ticket).toBe('fresh-ticket');
    expect(connect).toHaveBeenCalledTimes(1);
    stopSecond();
  });

  it('retries failed ticket acquisition with capped backoff and connects after recovery', async () => {
    getTicket.mockRejectedValue(new Error('Temporarily unavailable'));
    const dispose = subscribe();
    await Promise.resolve();
    await Promise.resolve();
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      const attempts = getTicket.mock.calls.length;
      await jest.advanceTimersByTimeAsync(delay - 1);
      expect(getTicket).toHaveBeenCalledTimes(attempts);
      await jest.advanceTimersByTimeAsync(1);
      expect(getTicket).toHaveBeenCalledTimes(attempts + 1);
    }
    expect(createManager).not.toHaveBeenCalled();
    getTicket.mockResolvedValue({ ticket: 'recovered-ticket', expiresAt: 100 });
    await jest.advanceTimersByTimeAsync(30_000);
    expect(config.ticket).toBe('recovered-ticket');
    expect(connect).toHaveBeenCalledTimes(1);
    config.onEvent(frame());
    expect(onSnapshot).toHaveBeenCalledWith(snapshot);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(getTicket).toHaveBeenCalledTimes(9);
    dispose();
  });

  it('cancels scheduled ticket retries when disposed', async () => {
    getTicket.mockRejectedValue(new Error('Temporarily unavailable'));
    const dispose = subscribe();
    await Promise.resolve();
    await Promise.resolve();
    dispose();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(getTicket).toHaveBeenCalledTimes(1);
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(createManager).not.toHaveBeenCalled();
  });

  it('does not schedule another retry when an in-flight ticket fails after disposal', async () => {
    const ticket = Promise.withResolvers<{ ticket: string; expiresAt: number }>();
    getTicket.mockReturnValue(ticket.promise);
    const dispose = subscribe();
    dispose();
    ticket.reject(new Error('Temporarily unavailable'));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(getTicket).toHaveBeenCalledTimes(1);
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(createManager).not.toHaveBeenCalled();
  });
});
