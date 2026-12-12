import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { CLOUD_AGENT_SELF_TARGET_ERROR_CODE } from '@kilocode/app-shared/cloud-agent-error';
import {
  CLOUD_AGENT_SELF_TARGET_REFUSAL_MESSAGE,
  cloudAgentSelfTargetMiddleware,
  cloudAgentSelfTargetRefusalError,
} from './cloud-agent-self-target';

const SELF_TARGET_MESSAGE = 'Cloud Agent target cannot be the parent session';
const PATH = 'cloudAgentNext.getSession';

const logLines: string[] = [];

beforeEach(() => {
  logLines.length = 0;
  jest.spyOn(console, 'log').mockImplementation((line?: unknown) => {
    logLines.push(String(line));
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function workerRefusal(clientErrorCode?: string): Error {
  return Object.assign(new Error(SELF_TARGET_MESSAGE), {
    name: 'TRPCClientError',
    data: {
      code: 'FORBIDDEN',
      httpStatus: 403,
      ...(clientErrorCode === undefined
        ? {}
        : {
            clientError: { code: clientErrorCode, message: SELF_TARGET_MESSAGE, retryable: false },
          }),
    },
  });
}

function wrapped(error: Error): TRPCError {
  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: error.message,
    cause: error,
  });
}

describe('cloudAgentSelfTargetRefusalError', () => {
  test('classifies the worker self-target refusal found on the tRPC cause', () => {
    const mapped = cloudAgentSelfTargetRefusalError(
      wrapped(workerRefusal(CLOUD_AGENT_SELF_TARGET_ERROR_CODE))
    );

    expect(mapped).toBeInstanceOf(TRPCError);
    expect(mapped).toMatchObject({
      code: 'FORBIDDEN',
      message: CLOUD_AGENT_SELF_TARGET_REFUSAL_MESSAGE,
    });
    expect(mapped?.cause).toBeInstanceOf(Error);
  });

  test('reads the client code from the transport shape when data is absent', () => {
    const raw = Object.assign(new Error(SELF_TARGET_MESSAGE), {
      name: 'TRPCClientError',
      shape: {
        data: {
          code: 'FORBIDDEN',
          clientError: { code: CLOUD_AGENT_SELF_TARGET_ERROR_CODE, retryable: false },
        },
      },
    });

    expect(cloudAgentSelfTargetRefusalError(wrapped(raw))).toBeInstanceOf(TRPCError);
  });

  test('leaves a genuine cross-session refusal unchanged', () => {
    const crossSession = Object.assign(
      new Error('Cloud Agent target is not a direct child of this parent'),
      {
        name: 'TRPCClientError',
        data: { code: 'FORBIDDEN', httpStatus: 403 },
      }
    );

    expect(cloudAgentSelfTargetRefusalError(wrapped(crossSession))).toBeUndefined();
  });

  test('does not match on the refusal message or the tRPC code alone', () => {
    const sameMessage = Object.assign(new Error(SELF_TARGET_MESSAGE), {
      name: 'TRPCClientError',
      data: { code: 'FORBIDDEN', httpStatus: 403 },
    });

    expect(cloudAgentSelfTargetRefusalError(wrapped(sameMessage))).toBeUndefined();
  });

  test('leaves an unexpected failure unchanged', () => {
    expect(
      cloudAgentSelfTargetRefusalError(
        wrapped(
          Object.assign(new Error('worker failed'), { data: { code: 'INTERNAL_SERVER_ERROR' } })
        )
      )
    ).toBeUndefined();
  });
});

describe('cloudAgentSelfTargetMiddleware', () => {
  test('answers the deliberate refusal as FORBIDDEN and counts it once', async () => {
    const error = wrapped(workerRefusal(CLOUD_AGENT_SELF_TARGET_ERROR_CODE));

    const result = await cloudAgentSelfTargetMiddleware({
      path: PATH,
      next: async () => ({ ok: false as const, error, marker: 'middlewareMarker', ctx: 'kept' }),
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: CLOUD_AGENT_SELF_TARGET_REFUSAL_MESSAGE,
      },
      // The rest of the middleware result must survive the error replacement.
      marker: 'middlewareMarker',
      ctx: 'kept',
    });
    expect(logLines).toHaveLength(1);
    expect(JSON.parse(logLines[0])).toEqual({
      type: 'cloud_agent_self_target_refused',
      path: PATH,
    });
  });

  test('passes a genuine cross-session refusal through without counting it', async () => {
    const error = wrapped(
      Object.assign(new Error('Cloud Agent target is not a direct child of this parent'), {
        data: { code: 'FORBIDDEN', httpStatus: 403 },
      })
    );

    const result = await cloudAgentSelfTargetMiddleware({
      path: PATH,
      next: async () => ({ ok: false as const, error }),
    });

    expect(result).toEqual({ ok: false, error });
    expect(logLines).toHaveLength(0);
  });

  test('returns a successful result unchanged', async () => {
    const result = await cloudAgentSelfTargetMiddleware({
      path: PATH,
      next: async () => ({ ok: true as const, data: 'value' }),
    });

    expect(result).toEqual({ ok: true, data: 'value' });
    expect(logLines).toHaveLength(0);
  });
});
