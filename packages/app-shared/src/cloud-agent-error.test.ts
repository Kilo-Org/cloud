import { describe, expect, it } from 'vitest';

import {
  BYOK_INVALID_REQUEST_MESSAGE,
  CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES,
  CLOUD_AGENT_CONTROL_REASON_MESSAGES,
  CLOUD_AGENT_HTTP_STATUS_TO_TRPC_CODE,
  CLOUD_AGENT_SAFE_FAILURE_MESSAGES,
  CLOUD_AGENT_USER_FAILURE_MESSAGES,
  CLOUD_AGENT_WORKSPACE_FAILURE_MESSAGES,
  isCloudAgentModelCatalogUnavailableMessage,
  formatGitHubRepositoryAuthorizationErrorMessage,
  GITHUB_REPOSITORY_ACCESS_DENIAL_REASONS,
  isCloudAgentRefusalStatus,
  isGitHubRepositoryAccessDenialMessage,
  isGitHubRepositoryAccessDenialReason,
  isTerminalCloudAgentAccessError,
  readCloudAgentErrorFields,
  sessionReadUnavailableMessage,
} from './cloud-agent-error';

describe('CLOUD_AGENT_HTTP_STATUS_TO_TRPC_CODE', () => {
  it.each([
    [400, 'BAD_REQUEST'],
    [401, 'UNAUTHORIZED'],
    [402, 'PAYMENT_REQUIRED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [405, 'METHOD_NOT_SUPPORTED'],
    [408, 'TIMEOUT'],
    [409, 'CONFLICT'],
    [412, 'PRECONDITION_FAILED'],
    [413, 'PAYLOAD_TOO_LARGE'],
    [415, 'UNSUPPORTED_MEDIA_TYPE'],
    [422, 'UNPROCESSABLE_CONTENT'],
    [429, 'TOO_MANY_REQUESTS'],
    [499, 'CLIENT_CLOSED_REQUEST'],
    [500, 'INTERNAL_SERVER_ERROR'],
    [501, 'NOT_IMPLEMENTED'],
    [502, 'BAD_GATEWAY'],
    [503, 'SERVICE_UNAVAILABLE'],
    [504, 'GATEWAY_TIMEOUT'],
  ] as const)('maps %i to %s', (status, code) => {
    expect(CLOUD_AGENT_HTTP_STATUS_TO_TRPC_CODE[status]).toBe(code);
  });

  it('has no entry for an unmapped status', () => {
    expect(
      (CLOUD_AGENT_HTTP_STATUS_TO_TRPC_CODE as Record<number, string | undefined>)[418]
    ).toBeUndefined();
  });
});

describe('isCloudAgentRefusalStatus', () => {
  it.each([
    [400, true],
    [401, true],
    [402, true],
    [403, true],
    [404, true],
    [405, true],
    [408, false],
    [409, true],
    [412, true],
    [413, true],
    [415, true],
    [422, true],
    [429, true],
    [499, false],
    [500, false],
    [501, false],
    [502, false],
    [503, false],
    [504, false],
  ] as const)('classifies mapped status %i as refusal=%s', (status, refused) => {
    expect(isCloudAgentRefusalStatus(status)).toBe(refused);
  });

  it.each([418, 700])('does not treat unmapped status %i as a refusal', status => {
    expect(isCloudAgentRefusalStatus(status)).toBe(false);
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

describe('isTerminalCloudAgentAccessError', () => {
  it.each([
    [{ data: { code: 'FORBIDDEN' } }],
    [{ data: { code: 'UNAUTHORIZED' } }],
    [{ data: { code: 'NOT_FOUND' } }],
    [{ data: { httpStatus: 403 } }],
    [{ data: { httpStatus: 404 } }],
    [{ data: {}, shape: { code: 'FORBIDDEN' } }],
    [{ data: {}, shape: { data: { code: 'NOT_FOUND', httpStatus: 404 } } }],
    [{ shape: { data: { httpStatus: 403 } } }],
  ])('treats %j as a terminal access error', error => {
    expect(isTerminalCloudAgentAccessError(error)).toBe(true);
  });

  it.each([
    null,
    undefined,
    'boom',
    new Error('network'),
    { data: { code: 'BAD_REQUEST', httpStatus: 400 } },
    { data: { httpStatus: 503 } },
    { shape: { code: -32000 } },
    { shape: { data: { httpStatus: 500 } } },
  ])('does not treat %j as a terminal access error', error => {
    expect(isTerminalCloudAgentAccessError(error)).toBe(false);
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

describe('CLOUD_AGENT_SAFE_FAILURE_MESSAGES', () => {
  it('derives every canonical server failure message into the safe list', () => {
    for (const messages of [
      CLOUD_AGENT_USER_FAILURE_MESSAGES,
      CLOUD_AGENT_WORKSPACE_FAILURE_MESSAGES,
      CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES,
      CLOUD_AGENT_CONTROL_REASON_MESSAGES,
    ]) {
      for (const message of Object.values(messages)) {
        expect(CLOUD_AGENT_SAFE_FAILURE_MESSAGES).toContain(message);
      }
    }
  });

  it('keeps the BYOK invalid-request message out of the prefix-matching list', () => {
    expect(CLOUD_AGENT_SAFE_FAILURE_MESSAGES).not.toContain(BYOK_INVALID_REQUEST_MESSAGE);
  });
});

describe('isCloudAgentModelCatalogUnavailableMessage', () => {
  it.each([
    'The Kilo model catalog could not be loaded',
    'The Kilo model catalog could not be loaded (network error)',
    'The Kilo model catalog could not be loaded (unreadable response)',
    'The Kilo model catalog could not be loaded (HTTP error)',
    'The Kilo model catalog could not be loaded (HTTP 404)',
  ])('accepts %s', message => {
    expect(isCloudAgentModelCatalogUnavailableMessage(message)).toBe(true);
  });

  it.each([
    'The Kilo model catalog could not be loaded (unknown)',
    'The Kilo model catalog could not be loaded (HTTP 40)',
    'The Kilo model catalog could not be loaded (network error) extra',
    'The Kilo model catalog could not be loaded: detail',
  ])('rejects %s', message => {
    expect(isCloudAgentModelCatalogUnavailableMessage(message)).toBe(false);
  });
});

describe('GITHUB_REPOSITORY_ACCESS_DENIAL_REASONS', () => {
  it('lists the exact installation-lookup denial reasons in order', () => {
    expect(GITHUB_REPOSITORY_ACCESS_DENIAL_REASONS).toEqual([
      'no_installation_found',
      'repository_not_installed',
      'integration_mismatch',
    ]);
  });
});

describe('isGitHubRepositoryAccessDenialReason', () => {
  it.each(GITHUB_REPOSITORY_ACCESS_DENIAL_REASONS)('accepts %s', reason => {
    expect(isGitHubRepositoryAccessDenialReason(reason)).toBe(true);
  });

  it.each([
    'rpc_error',
    'service_not_configured',
    'database_not_configured',
    'installation_login_repair_incomplete',
    'invalid_repo_format',
    'invalid_org_id',
    'no_installation_found ',
  ])('rejects %s', reason => {
    expect(isGitHubRepositoryAccessDenialReason(reason)).toBe(false);
  });
});

describe('formatGitHubRepositoryAuthorizationErrorMessage', () => {
  it('formats the canonical wire message', () => {
    expect(formatGitHubRepositoryAuthorizationErrorMessage('repository_not_installed')).toBe(
      'GitHub repository authorization failed (repository_not_installed)'
    );
    expect(
      formatGitHubRepositoryAuthorizationErrorMessage('installation_login_repair_incomplete')
    ).toBe('GitHub repository authorization failed (installation_login_repair_incomplete)');
  });
});

describe('isGitHubRepositoryAccessDenialMessage', () => {
  it.each(GITHUB_REPOSITORY_ACCESS_DENIAL_REASONS)('accepts the canonical %s message', reason => {
    expect(
      isGitHubRepositoryAccessDenialMessage(formatGitHubRepositoryAuthorizationErrorMessage(reason))
    ).toBe(true);
  });

  it.each([
    'rpc_error',
    'service_not_configured',
    'database_not_configured',
    'installation_login_repair_incomplete',
  ])('rejects the transient or service reason %s', reason => {
    expect(
      isGitHubRepositoryAccessDenialMessage(formatGitHubRepositoryAuthorizationErrorMessage(reason))
    ).toBe(false);
  });

  it.each([
    'GitHub repository authorization failed (repository_not_installed) extra',
    'prefix GitHub repository authorization failed (repository_not_installed)',
    'GitHub repository authorization failed (',
    'GitHub repository authorization failed ()',
    '',
  ])('rejects a non-exact message %s', message => {
    expect(isGitHubRepositoryAccessDenialMessage(message)).toBe(false);
  });
});
