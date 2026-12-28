import { describe, expect, it } from 'vitest';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import {
  CLOUD_AGENT_SELF_TARGET_ERROR_CODE,
  WRAPPER_SOCKET_LOSS_ERROR_CODE,
} from '@kilocode/app-shared/cloud-agent-error';

import { buildTrpcErrorResponse, createClientError, projectTrpcErrorData } from './trpc-error.js';

describe('createClientError', () => {
  it.each([
    ['PAYMENT_REQUIRED', 402, 'INSUFFICIENT_CREDITS'],
    ['CONFLICT', 409, 'COMPUTE_STOPPING'],
    ['SERVICE_UNAVAILABLE', 503, 'BILLING_UNAVAILABLE'],
  ])('projects validated %s billing failure at HTTP %i', (code, httpStatus, billingCode) => {
    const billingFailure = {
      code: billingCode,
      payer: { type: 'user', id: 'user-1' },
      retryable: code !== 'PAYMENT_REQUIRED',
    };
    expect(
      projectTrpcErrorData({ code, httpStatus }, 'Safe message', { billingFailure })
    ).toMatchObject({ billingFailure });
  });

  it('omits malformed billing failures', () => {
    expect(
      projectTrpcErrorData({ code: 'PAYMENT_REQUIRED', httpStatus: 402 }, 'Safe', {
        billingFailure: { code: 'INSUFFICIENT_CREDITS' },
      })
    ).not.toHaveProperty('billingFailure');
  });
  it.each([
    'PARSE_ERROR',
    'BAD_REQUEST',
    'UNAUTHORIZED',
    'PAYMENT_REQUIRED',
    'FORBIDDEN',
    'NOT_FOUND',
    'METHOD_NOT_SUPPORTED',
    'NOT_IMPLEMENTED',
    'CONFLICT',
    'PRECONDITION_FAILED',
    'PAYLOAD_TOO_LARGE',
    'UNSUPPORTED_MEDIA_TYPE',
    'UNPROCESSABLE_CONTENT',
  ])('classifies %s as non-retryable', code => {
    expect(createClientError(code, 'public message')).toEqual({
      code,
      message: 'public message',
      retryable: false,
    });
  });

  it.each([
    'TOO_MANY_REQUESTS',
    'TIMEOUT',
    'CLIENT_CLOSED_REQUEST',
    'INTERNAL_SERVER_ERROR',
    'SERVICE_UNAVAILABLE',
    'FUTURE_ERROR',
  ])('classifies %s as retryable', code => {
    expect(createClientError(code, 'public message').retryable).toBe(true);
  });

  it('uses a valid explicit legacy cause without replacing the tRPC message', () => {
    expect(
      projectTrpcErrorData(
        { code: 'SERVICE_UNAVAILABLE', httpStatus: 503, path: 'send' },
        'Admission failed',
        { error: 'SANDBOX_CONNECT_FAILED', message: 'internal detail', retryable: true }
      )
    ).toEqual({
      code: 'SERVICE_UNAVAILABLE',
      httpStatus: 503,
      path: 'send',
      error: 'SANDBOX_CONNECT_FAILED',
      retryable: true,
      clientError: {
        code: 'SANDBOX_CONNECT_FAILED',
        message: 'Admission failed',
        retryable: true,
      },
    });
  });

  it('projects the wrapper socket-loss marker as a retryable client error', () => {
    expect(
      projectTrpcErrorData(
        { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 },
        'Agent board is temporarily unavailable',
        { error: WRAPPER_SOCKET_LOSS_ERROR_CODE, retryable: true }
      )
    ).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      error: WRAPPER_SOCKET_LOSS_ERROR_CODE,
      retryable: true,
      clientError: {
        code: WRAPPER_SOCKET_LOSS_ERROR_CODE,
        message: 'Agent board is temporarily unavailable',
        retryable: true,
      },
    });
  });

  it('projects the self-target refusal code as a non-retryable client error', () => {
    expect(
      projectTrpcErrorData(
        { code: 'FORBIDDEN', httpStatus: 403 },
        'Cloud Agent target cannot be the parent session',
        { error: CLOUD_AGENT_SELF_TARGET_ERROR_CODE, retryable: false }
      )
    ).toMatchObject({
      code: 'FORBIDDEN',
      error: CLOUD_AGENT_SELF_TARGET_ERROR_CODE,
      retryable: false,
      clientError: {
        code: CLOUD_AGENT_SELF_TARGET_ERROR_CODE,
        message: 'Cloud Agent target cannot be the parent session',
        retryable: false,
      },
    });
  });

  it('keeps known non-retryable codes non-retryable despite an inconsistent cause', () => {
    expect(
      projectTrpcErrorData({ code: 'BAD_REQUEST', httpStatus: 400 }, 'Invalid request', {
        error: 'BAD_REQUEST',
        retryable: true,
      })
    ).toMatchObject({
      error: 'BAD_REQUEST',
      retryable: false,
      clientError: {
        code: 'BAD_REQUEST',
        message: 'Invalid request',
        retryable: false,
      },
    });
  });

  it.each([
    null,
    'failure',
    { error: 'lowercase', retryable: false },
    { error: 'VALID_CODE' },
    { error: 'VALID_CODE', retryable: 'yes' },
    { error: 'VALID_CODE', retryable: true, message: 42 },
    { arbitrary: 'exception detail' },
  ])('ignores malformed cause %j', cause => {
    expect(
      projectTrpcErrorData(
        { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 },
        'Safe message',
        cause
      )
    ).toEqual({
      code: 'INTERNAL_SERVER_ERROR',
      httpStatus: 500,
      clientError: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Safe message',
        retryable: true,
      },
    });
  });
});

describe('buildTrpcErrorResponse', () => {
  it.each([
    [400, 'BAD_REQUEST', false],
    [401, 'UNAUTHORIZED', false],
    [402, 'PAYMENT_REQUIRED', false],
    [403, 'FORBIDDEN', false],
    [404, 'NOT_FOUND', false],
    [405, 'METHOD_NOT_SUPPORTED', false],
    [408, 'TIMEOUT', true],
    [409, 'CONFLICT', false],
    [412, 'PRECONDITION_FAILED', false],
    [413, 'PAYLOAD_TOO_LARGE', false],
    [415, 'UNSUPPORTED_MEDIA_TYPE', false],
    [422, 'UNPROCESSABLE_CONTENT', false],
    [429, 'TOO_MANY_REQUESTS', true],
    [499, 'CLIENT_CLOSED_REQUEST', true],
    [500, 'INTERNAL_SERVER_ERROR', true],
    [501, 'NOT_IMPLEMENTED', false],
    [502, 'BAD_GATEWAY', true],
    [503, 'SERVICE_UNAVAILABLE', true],
    [504, 'GATEWAY_TIMEOUT', true],
  ] as const)(
    'maps HTTP %i to %s without changing envelope metadata',
    async (status, code, retryable) => {
      const response = buildTrpcErrorResponse(status, 'Original message', 'send');
      const body = await response.json();

      expect(response.status).toBe(status);
      expect(body).toEqual({
        error: {
          message: 'Original message',
          code: TRPC_ERROR_CODES_BY_KEY[code],
          data: {
            code,
            httpStatus: status,
            path: 'send',
            clientError: {
              code,
              message: 'Original message',
              retryable,
            },
          },
        },
      });
    }
  );

  it('falls back to INTERNAL_SERVER_ERROR for an unmapped status', async () => {
    const response = buildTrpcErrorResponse(418, 'Teapot', 'send');
    const body = await response.json();

    expect(response.status).toBe(418);
    expect(body).toMatchObject({
      error: { data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 418 } },
    });
  });
});
