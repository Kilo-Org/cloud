import { describe, expect, it } from 'vitest';

import {
  INSUFFICIENT_CREDITS_MESSAGE,
  readCloudAgentErrorFields,
  sessionReadUnavailableMessage,
} from './cloud-agent-error';
import {
  MINIMUM_CREDIT_BALANCE_DOLLARS,
  MINIMUM_CREDIT_BALANCE_MICRODOLLARS,
  toMicrodollars,
} from './utils';

describe('minimum credit balance contract', () => {
  it('derives the refusal copy and microdollar threshold from one dollar value', () => {
    expect(INSUFFICIENT_CREDITS_MESSAGE).toBe(
      `Insufficient credits: $${MINIMUM_CREDIT_BALANCE_DOLLARS} minimum required`
    );
    expect(MINIMUM_CREDIT_BALANCE_MICRODOLLARS).toBe(
      toMicrodollars(MINIMUM_CREDIT_BALANCE_DOLLARS)
    );
  });
});

describe('readCloudAgentErrorFields', () => {
  it('reads code and httpStatus from data', () => {
    expect(readCloudAgentErrorFields({ data: { code: 'CONFLICT', httpStatus: 409 } })).toEqual({
      code: 'CONFLICT',
      httpStatus: 409,
      answeredByServer: true,
    });
  });

  it('falls back to shape.code for the code only', () => {
    expect(readCloudAgentErrorFields({ data: {}, shape: { code: 'PAYMENT_REQUIRED' } })).toEqual({
      code: 'PAYMENT_REQUIRED',
      answeredByServer: true,
    });
  });

  it('falls back to shape.data for code and httpStatus', () => {
    expect(
      readCloudAgentErrorFields({
        data: {},
        shape: { data: { code: 'FORBIDDEN', httpStatus: 403 } },
      })
    ).toEqual({ code: 'FORBIDDEN', httpStatus: 403, answeredByServer: true });
  });

  it('prefers the semantic code over the numeric JSON-RPC code', () => {
    expect(
      readCloudAgentErrorFields({
        data: { code: 'NOT_FOUND', httpStatus: 404 },
        shape: { code: -32001, data: { code: 'NOT_FOUND', httpStatus: 404 } },
      })
    ).toEqual({ code: 'NOT_FOUND', httpStatus: 404, answeredByServer: true });
  });

  it('prefers data over shape.data when they disagree', () => {
    expect(
      readCloudAgentErrorFields({
        data: { code: 'BAD_REQUEST' },
        shape: { data: { code: 'CONFLICT' } },
      })
    ).toEqual({ code: 'BAD_REQUEST', answeredByServer: true });
  });

  it('ignores wrong-typed fields', () => {
    expect(readCloudAgentErrorFields({ data: { code: 409, httpStatus: '409' } })).toEqual({
      answeredByServer: false,
    });
  });

  it('reports a server answer without a code for a numeric JSON-RPC code alone', () => {
    const fields = readCloudAgentErrorFields({ shape: { code: -32000 } });

    expect(fields).toEqual({ answeredByServer: true });
    expect(fields.code).toBeUndefined();
  });

  it('reports no server answer for passthrough-only fields', () => {
    expect(readCloudAgentErrorFields({ data: { message: 'x' } })).toEqual({
      answeredByServer: false,
    });
  });

  it.each([null, undefined, 'boom', 42])('returns no fields for the non-object %j', error => {
    expect(readCloudAgentErrorFields(error)).toEqual({ answeredByServer: false });
  });
});

describe('sessionReadUnavailableMessage', () => {
  function workerError(code: string, message: string): Error {
    return Object.assign(new Error(message), { data: { code, httpStatus: 503 } });
  }

  it('recognizes the workspace artifacts read copy', () => {
    expect(
      sessionReadUnavailableMessage(
        workerError('SERVICE_UNAVAILABLE', 'Workspace artifacts are temporarily unavailable')
      )
    ).toBe('Workspace artifacts are temporarily unavailable');
  });

  it('keeps a not-found artifacts answer out of the retryable class', () => {
    expect(sessionReadUnavailableMessage(workerError('NOT_FOUND', 'Session not found'))).toBe(
      undefined
    );
  });
});
