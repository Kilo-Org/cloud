import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

type LiveDeviceSessionCounts = { app: number; deviceAuth: number; total: number };
type RealtimeCloseSummary = {
  sessions: number;
  coveredTuples: number;
  pending: number;
  sending: number;
  delivered: number;
  failed: number;
};
type UnconfirmedClosures = Record<string, number>;
type RevokeParams = {
  createdBefore: Date;
  batchSize?: number;
  realtimeClose?: 'send' | 'enqueue' | 'skip';
  onBatch?: (progress: { batch: number; revokedInBatch: number; revokedTotal: number }) => void;
};

const closeAllDrizzleConnectionsMock = jest.fn<() => Promise<void>>();
const countLiveDeviceSessionsMock =
  jest.fn<(createdBefore: Date) => Promise<LiveDeviceSessionCounts>>();
const revokeAllLiveDeviceSessionsMock = jest.fn<
  (params: RevokeParams) => Promise<{
    revoked: number;
    batches: number;
    unconfirmedRealtimeClosures: UnconfirmedClosures;
    realtimeClosesEnqueued: number;
  }>
>();
const closeSecretRotationRevokedDeviceSessionsMock = jest.fn<
  (params: RevokeParams) => Promise<{
    scanned: number;
    batches: number;
    unconfirmedRealtimeClosures: UnconfirmedClosures;
    realtimeClosesEnqueued: number;
  }>
>();
const summarizeSecretRotationRealtimeClosesMock =
  jest.fn<(createdBefore: Date) => Promise<RealtimeCloseSummary>>();
const countSecretRotationRevokedSessionsMock = jest.fn<() => Promise<number>>();
const cliConfirmMock = jest.fn<(message: string) => Promise<boolean>>();

jest.mock('@/lib/load-env', () => ({}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  primaryDatabaseHost: () => 'db.example.test',
  closeAllDrizzleConnections: () => closeAllDrizzleConnectionsMock(),
}));

jest.mock('@kilocode/web-shared/lib/auth/device-session-cache', () => ({
  DEVICE_SESSION_CACHE_TTL_MS: 60_000,
}));

jest.mock('@/lib/auth/revoke-all-device-sessions', () => ({
  DEFAULT_REVOKE_BATCH_SIZE: 1000,
  SECRET_ROTATION_REVOKED_REASON: 'secret_rotation',
  countLiveDeviceSessions: (createdBefore: Date) => countLiveDeviceSessionsMock(createdBefore),
  revokeAllLiveDeviceSessions: (params: RevokeParams) => revokeAllLiveDeviceSessionsMock(params),
  closeSecretRotationRevokedDeviceSessions: (params: RevokeParams) =>
    closeSecretRotationRevokedDeviceSessionsMock(params),
  summarizeSecretRotationRealtimeCloses: (createdBefore: Date) =>
    summarizeSecretRotationRealtimeClosesMock(createdBefore),
  countSecretRotationRevokedSessions: () => countSecretRotationRevokedSessionsMock(),
}));

jest.mock('@kilocode/db/device-session-realtime-outbox', () => ({
  DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS: ['session-ingest', 'event-service'],
}));

jest.mock('@/lib/auth/device-session-realtime', () => ({
  emptyUnconfirmedDeviceClosures: () => ({ 'session-ingest': 0, 'event-service': 0 }),
  accumulateUnconfirmedDeviceClosures: (
    total: Record<string, number>,
    batch: Record<string, number>
  ) => {
    for (const key of Object.keys(total)) total[key] += batch[key] ?? 0;
  },
}));

jest.mock('@/scripts/lib/cli-confirm', () => ({
  cliConfirm: (message: string) => cliConfirmMock(message),
}));

async function loadScript() {
  await import('@/scripts/d2026-11-25_revoke-device-sessions-for-secret-rotation');
}

describe('device-session revocation script entrypoint', () => {
  let originalArgv: string[];
  let logSpy: jest.SpiedFunction<typeof console.log>;
  let errorSpy: jest.SpiedFunction<typeof console.error>;
  let connectionsClosed: Promise<void>;
  let resolveConnectionsClosed!: () => void;

  beforeEach(() => {
    jest.resetModules();
    originalArgv = process.argv;
    process.exitCode = undefined;
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    connectionsClosed = new Promise<void>(resolve => {
      resolveConnectionsClosed = resolve;
    });
    closeAllDrizzleConnectionsMock.mockReset().mockImplementation(async () => {
      resolveConnectionsClosed();
    });
    countLiveDeviceSessionsMock.mockReset();
    revokeAllLiveDeviceSessionsMock.mockReset();
    closeSecretRotationRevokedDeviceSessionsMock.mockReset();
    summarizeSecretRotationRealtimeClosesMock.mockReset();
    countSecretRotationRevokedSessionsMock.mockReset();
    cliConfirmMock.mockReset();
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = undefined;
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  test('declining the live-session revocation prompt returns early without revoking', async () => {
    process.argv = ['node', 'script', '--execute'];
    countLiveDeviceSessionsMock.mockResolvedValue({ app: 1, deviceAuth: 1, total: 2 });
    cliConfirmMock.mockResolvedValue(false);

    await loadScript();

    await connectionsClosed;
    expect(closeAllDrizzleConnectionsMock).toHaveBeenCalledTimes(1);
    expect(cliConfirmMock).toHaveBeenCalledTimes(1);
    expect(cliConfirmMock.mock.calls[0]?.[0]).toContain('Revoke 2 live device sessions');
    expect(countLiveDeviceSessionsMock).toHaveBeenCalledTimes(1);
    expect(revokeAllLiveDeviceSessionsMock).not.toHaveBeenCalled();
    expect(closeSecretRotationRevokedDeviceSessionsMock).not.toHaveBeenCalled();
    expect(summarizeSecretRotationRealtimeClosesMock).not.toHaveBeenCalled();
    expect(countSecretRotationRevokedSessionsMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  test('declining the live-session prompt skips the authoritative close retry pass', async () => {
    process.argv = [
      'node',
      'script',
      '--execute',
      '--retry-realtime-closes',
      '--require-realtime-close',
    ];
    countLiveDeviceSessionsMock.mockResolvedValue({ app: 0, deviceAuth: 1, total: 1 });
    cliConfirmMock.mockResolvedValue(false);

    await loadScript();

    await connectionsClosed;
    expect(closeAllDrizzleConnectionsMock).toHaveBeenCalledTimes(1);
    expect(cliConfirmMock).toHaveBeenCalledTimes(1);
    expect(revokeAllLiveDeviceSessionsMock).not.toHaveBeenCalled();
    expect(closeSecretRotationRevokedDeviceSessionsMock).not.toHaveBeenCalled();
    expect(summarizeSecretRotationRealtimeClosesMock).not.toHaveBeenCalled();
    expect(countSecretRotationRevokedSessionsMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  test.each(['--retry-realtime-closes', '--require-realtime-close'])(
    'declining the realtime-close retry prompt with no live sessions returns early (%s)',
    async flag => {
      process.argv = ['node', 'script', '--execute', flag];
      countLiveDeviceSessionsMock.mockResolvedValue({ app: 0, deviceAuth: 0, total: 0 });
      cliConfirmMock.mockResolvedValue(false);

      await loadScript();

      await connectionsClosed;
      expect(closeAllDrizzleConnectionsMock).toHaveBeenCalledTimes(1);
      expect(cliConfirmMock).toHaveBeenCalledTimes(1);
      expect(cliConfirmMock.mock.calls[0]?.[0]).toContain('Retry realtime closes');
      expect(countLiveDeviceSessionsMock).toHaveBeenCalledTimes(1);
      expect(revokeAllLiveDeviceSessionsMock).not.toHaveBeenCalled();
      expect(closeSecretRotationRevokedDeviceSessionsMock).not.toHaveBeenCalled();
      expect(summarizeSecretRotationRealtimeClosesMock).not.toHaveBeenCalled();
      expect(countSecretRotationRevokedSessionsMock).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    }
  );

  test('confirming the live-session prompt revokes and reports remaining sessions', async () => {
    process.argv = ['node', 'script', '--execute', '--batch-size=5'];
    countLiveDeviceSessionsMock
      .mockResolvedValueOnce({ app: 1, deviceAuth: 1, total: 2 })
      .mockResolvedValueOnce({ app: 0, deviceAuth: 0, total: 0 });
    countSecretRotationRevokedSessionsMock.mockResolvedValue(2);
    cliConfirmMock.mockResolvedValue(true);
    revokeAllLiveDeviceSessionsMock.mockImplementation(async params => {
      params.onBatch?.({ batch: 1, revokedInBatch: 2, revokedTotal: 2 });
      return {
        revoked: 2,
        batches: 1,
        unconfirmedRealtimeClosures: { 'session-ingest': 0, 'event-service': 0 },
        realtimeClosesEnqueued: 0,
      };
    });

    await loadScript();

    await connectionsClosed;
    expect(closeAllDrizzleConnectionsMock).toHaveBeenCalledTimes(1);
    expect(cliConfirmMock).toHaveBeenCalledTimes(1);
    expect(revokeAllLiveDeviceSessionsMock).toHaveBeenCalledTimes(1);
    expect(revokeAllLiveDeviceSessionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        batchSize: 5,
        realtimeClose: 'enqueue',
        onBatch: expect.any(Function),
      })
    );
    expect(countLiveDeviceSessionsMock).toHaveBeenCalledTimes(2);
    expect(countSecretRotationRevokedSessionsMock).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  test('confirming the realtime-close retry prompt enqueues and summarizes closes', async () => {
    process.argv = ['node', 'script', '--execute', '--require-realtime-close'];
    countLiveDeviceSessionsMock.mockResolvedValue({ app: 0, deviceAuth: 0, total: 0 });
    cliConfirmMock.mockResolvedValue(true);
    closeSecretRotationRevokedDeviceSessionsMock.mockResolvedValue({
      scanned: 1,
      batches: 1,
      unconfirmedRealtimeClosures: { 'session-ingest': 0, 'event-service': 0 },
      realtimeClosesEnqueued: 2,
    });
    summarizeSecretRotationRealtimeClosesMock.mockResolvedValue({
      sessions: 1,
      coveredTuples: 2,
      pending: 0,
      sending: 0,
      delivered: 2,
      failed: 0,
    });

    await loadScript();

    await connectionsClosed;
    expect(closeAllDrizzleConnectionsMock).toHaveBeenCalledTimes(1);
    expect(cliConfirmMock).toHaveBeenCalledTimes(1);
    expect(revokeAllLiveDeviceSessionsMock).not.toHaveBeenCalled();
    expect(closeSecretRotationRevokedDeviceSessionsMock).toHaveBeenCalledTimes(1);
    expect(closeSecretRotationRevokedDeviceSessionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        createdBefore: expect.any(Date),
        batchSize: 1000,
        realtimeClose: 'enqueue',
      })
    );
    expect(summarizeSecretRotationRealtimeClosesMock).toHaveBeenCalledTimes(1);
    expect(countSecretRotationRevokedSessionsMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  test('derives close gate and unconfirmed log line from the shared receiver list', async () => {
    process.argv = ['node', 'script', '--execute', '--require-realtime-close'];
    countLiveDeviceSessionsMock.mockResolvedValue({ app: 0, deviceAuth: 0, total: 0 });
    cliConfirmMock.mockResolvedValue(true);
    jest.doMock('@kilocode/db/device-session-realtime-outbox', () => ({
      DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS: [
        'session-ingest',
        'event-service',
        'third-receiver',
      ],
    }));
    jest.doMock('@/lib/auth/device-session-realtime', () => ({
      emptyUnconfirmedDeviceClosures: () => ({
        'session-ingest': 0,
        'event-service': 0,
        'third-receiver': 0,
      }),
      accumulateUnconfirmedDeviceClosures: (
        total: Record<string, number>,
        batch: Record<string, number>
      ) => {
        for (const key of Object.keys(total)) total[key] += batch[key] ?? 0;
      },
    }));
    closeSecretRotationRevokedDeviceSessionsMock.mockResolvedValue({
      scanned: 1,
      batches: 1,
      unconfirmedRealtimeClosures: {
        'session-ingest': 1,
        'event-service': 2,
        'third-receiver': 3,
      },
      realtimeClosesEnqueued: 3,
    });
    summarizeSecretRotationRealtimeClosesMock.mockResolvedValue({
      sessions: 1,
      coveredTuples: 2,
      pending: 0,
      sending: 0,
      delivered: 2,
      failed: 0,
    });

    await loadScript();

    await connectionsClosed;
    expect(process.exitCode).toBe(1);
    expect(logSpy.mock.calls.map(call => call[0])).toContain(
      'Unconfirmed realtime device-session closes: session-ingest 1, event-service 2, third-receiver 3'
    );
  });
});
