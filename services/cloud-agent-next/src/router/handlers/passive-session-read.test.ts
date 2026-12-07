import { afterEach, describe, expect, it, vi } from 'vitest';
import { WRAPPER_SOCKET_LOSS_ERROR_CODE } from '@kilocode/app-shared/cloud-agent-error';
import { classifyWrapperSocketLoss } from '../../control-plane/sandbox/wrapper-control-errors.js';
import type { ControlPlaneControlResult } from '../../shared/control-plane-protocol.js';
import type { TRPCContext } from '../../types.js';
import { router } from '../auth.js';
import { getBackgroundActivity } from './session-background.js';
import { getAgentBoard } from './session-board.js';

vi.mock('../../session-access.js', () => ({ requireCurrentSessionAccess: vi.fn() }));

const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const kiloSessionId = 'ses_12345678901234567890123456';
const testRouter = router({ getAgentBoard, getBackgroundActivity });

function fixture() {
  const kiloRequest = vi.fn<() => Promise<ControlPlaneControlResult>>();
  const get = vi.fn(() => ({ kiloRequest }));
  const caller = testRouter.createCaller({
    userId: 'user-1',
    authToken: 'test-token',
    env: {
      SANDBOX_SESSION: {
        idFromName: vi.fn(),
        get,
        getByName(name: string) {
          return this.get(this.idFromName(name));
        },
      },
    },
    request: new Request('https://example.com'),
  } as unknown as TRPCContext);
  return { caller, kiloRequest, get };
}

function failure(code: string, message: string) {
  return { ok: false, error: { code, message, retryable: true } } as const;
}

const disconnected = failure('not_ready', 'Wrapper disconnected');
const offline = failure('runtime_offline', 'Live runtime is not ready');
const unsupported = failure('unsupported', 'Operation not supported');
const invalidData = { ok: true, result: { unexpected: 'not for logs' } } as const;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('classifyWrapperSocketLoss', () => {
  it.each([
    ['not_ready', 'Wrapper is not connected', 'not_connected'],
    ['not_ready', 'Wrapper socket write failed', 'write_failed'],
    ['not_ready', 'Wrapper disconnected', 'disconnected'],
    ['busy', 'Wrapper disconnected', undefined],
    ['native_failed', 'Wrapper disconnected', undefined],
    ['not_ready', 'Wrapper disconnected unexpectedly', undefined],
    ['not_ready', 'Wrapper request timed out', undefined],
    ['not_ready', 'Native runtime is not available', undefined],
  ])('classifies %s / %s as %s', (code, message, expected) => {
    expect(classifyWrapperSocketLoss(failure(code, message).error)).toBe(expected);
  });
});

describe.each([
  {
    procedure: 'getAgentBoard',
    operation: 'session.board',
    label: 'Agent board',
    data: { ownerSessionID: kiloSessionId, revision: 1, messages: [], hasMore: false },
  },
  {
    procedure: 'getBackgroundActivity',
    operation: 'session.background',
    label: 'Background activity status',
    data: { sessionID: kiloSessionId, jobs: [], sessions: [], waits: [] },
  },
] as const)('$procedure', ({ procedure, operation, label, data }) => {
  it.each([
    { result: { ok: true, result: data } as const, expected: data, outcome: 'recovered' },
    { result: offline, expected: null, outcome: 'offline' },
  ])('replays once after disconnect: $outcome', async ({ result, expected, outcome }) => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { caller, kiloRequest, get } = fixture();
    kiloRequest.mockResolvedValueOnce(disconnected).mockResolvedValueOnce(result);

    const read = caller[procedure]({ cloudAgentSessionId: sessionId });
    const assertion = expect(read).resolves.toEqual(expected);
    await vi.advanceTimersByTimeAsync(0);
    expect(kiloRequest.mock.calls).toEqual([[{ name: operation }]]);
    await vi.advanceTimersByTimeAsync(299);
    expect(kiloRequest).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(kiloRequest.mock.calls).toEqual([[{ name: operation }], [{ name: operation }]]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'passive_read_transport_retry',
        procedure,
        lossClass: 'disconnected',
        outcome,
      })
    );
  });

  it('returns temporary unavailability if the single replay also loses the socket', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { caller, kiloRequest } = fixture();
    kiloRequest
      .mockResolvedValueOnce(disconnected)
      .mockResolvedValue(failure('not_ready', 'Wrapper is not connected'));

    const assertion = expect(
      caller[procedure]({ cloudAgentSessionId: sessionId })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: `${label} is temporarily unavailable`,
      cause: { error: WRAPPER_SOCKET_LOSS_ERROR_CODE, retryable: true },
    });
    await vi.advanceTimersByTimeAsync(300);
    await assertion;
    expect(kiloRequest).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'passive_read_transport_retry',
        procedure,
        lossClass: 'disconnected',
        outcome: 'socket_loss',
      })
    );
  });

  it('keeps known offline sessions null without replay', async () => {
    const { caller, kiloRequest } = fixture();
    kiloRequest.mockResolvedValue(offline);
    await expect(caller[procedure]({ cloudAgentSessionId: sessionId })).resolves.toBeNull();
    expect(kiloRequest).toHaveBeenCalledExactlyOnceWith({ name: operation });
  });

  it('keeps a session without a runtime registration null without replay', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { caller, kiloRequest } = fixture();
    kiloRequest.mockResolvedValue(failure('not_found', 'Session not found'));

    await expect(caller[procedure]({ cloudAgentSessionId: sessionId })).resolves.toBeNull();
    expect(kiloRequest).toHaveBeenCalledExactlyOnceWith({ name: operation });
    expect(log).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'passive_read_session_absent',
        procedure,
        code: 'not_found',
      })
    );
  });

  it.each([
    { result: failure('not_ready', 'Wrapper request timed out'), failureClass: 'wrapper_timeout' },
    { result: failure('timeout', 'Native request timed out'), failureClass: 'timeout' },
    { result: failure('busy', 'Wrapper disconnected'), failureClass: 'busy' },
    { result: failure('not_ready', 'Native runtime is not available'), failureClass: 'not_ready' },
    { result: failure('native_failed', 'not for logs'), failureClass: 'native_failed' },
    { result: failure('not for logs', 'not for logs'), failureClass: 'other' },
    { result: invalidData, failureClass: 'invalid_data' },
  ])(
    'keeps $failureClass a precondition failure without replay',
    async ({ result, failureClass }) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { caller, kiloRequest } = fixture();
      kiloRequest.mockResolvedValue(result);

      await expect(caller[procedure]({ cloudAgentSessionId: sessionId })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: `${label} is unavailable`,
      });
      expect(kiloRequest).toHaveBeenCalledExactlyOnceWith({ name: operation });
      expect(log).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: 'passive_read_precondition_failed',
          procedure,
          failureClass,
        })
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('not for logs');
    }
  );

  it('logs malformed replay data as a failure, not a recovery', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { caller, kiloRequest } = fixture();
    kiloRequest.mockResolvedValueOnce(disconnected).mockResolvedValueOnce(invalidData);

    const assertion = expect(
      caller[procedure]({ cloudAgentSessionId: sessionId })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: `${label} is unavailable`,
    });
    await vi.advanceTimersByTimeAsync(300);
    await assertion;
    expect(kiloRequest).toHaveBeenCalledTimes(2);
    expect(log.mock.calls).toEqual([
      [
        expect.objectContaining({
          message: 'passive_read_transport_retry',
          procedure,
          lossClass: 'disconnected',
          outcome: 'failed',
        }),
      ],
      [
        expect.objectContaining({
          message: 'passive_read_precondition_failed',
          procedure,
          failureClass: 'invalid_data',
        }),
      ],
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('not for logs');
  });

  it('keeps the thrown DO RPC error mapping without the socket-loss marker', async () => {
    const { caller, kiloRequest } = fixture();
    kiloRequest.mockRejectedValue(new Error('RPC failed'));

    const error = await caller[procedure]({ cloudAgentSessionId: sessionId }).catch(e => e);
    expect(error).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: `${label} is temporarily unavailable`,
    });
    expect(error.cause).toBeUndefined();
    expect(kiloRequest).toHaveBeenCalledExactlyOnceWith({ name: operation });
  });
});

it('keeps unsupported board reads null but rejects unsupported activity reads', async () => {
  const { caller, kiloRequest } = fixture();
  kiloRequest.mockResolvedValue(unsupported);
  await expect(caller.getAgentBoard({ cloudAgentSessionId: sessionId })).resolves.toBeNull();
  await expect(
    caller.getBackgroundActivity({ cloudAgentSessionId: sessionId })
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(kiloRequest.mock.calls).toEqual([
    [{ name: 'session.board' }],
    [{ name: 'session.background' }],
  ]);
});
