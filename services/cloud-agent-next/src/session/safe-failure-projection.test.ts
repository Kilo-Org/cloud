import {
  CLOUD_AGENT_ASSISTANT_FAILURE_REASONS,
  CLOUD_AGENT_FAILURE_CODES,
  CLOUD_AGENT_PROVIDER_OWNERSHIPS,
  CloudAgentCallbackFailureSchema,
  CloudAgentSafeFailureSchema,
  classifyCloudAgentFailure,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { describe, expect, it } from 'vitest';
import { nativeTurnError } from '../../wrapper/src/control-plane/kilo2-native-error.js';
import { publicEventProperties } from '../sandbox-session/sandbox-control-event.js';
import { assistantErrorDetail, missingAgentSlug } from '../shared/assistant-failure.js';
import type { AssistantMessage } from '@kilocode/sdk/v2';
import { sdkAssistantErrorSchema } from '@kilocode/session-ingest-contracts';
import {
  projectSafeSdkAssistantError,
  projectSafeSessionError,
} from '../shared/assistant-failure.js';
import {
  SAFE_FAILURE_MESSAGE_MAX_LENGTH,
  SafeFailureProjectionSchema,
  assistantFailureMessage,
  classifyAssistantFailureMessage,
  classifyAssistantFailure,
  genericFailureMessage,
  isAssistantInterrupt,
  projectSafeAssistantError,
  projectSafeFailure,
} from './safe-failure-projection.js';

const NESTED_PROVIDER_TIMEOUT_BODY = '{"type":"error","error":{"type":"timeout","code":504}}';
const catalogFailure = (detail: string) =>
  `Failed to load the Kilo model catalog (${detail}). Check your connection and credentials.`;

describe('native v2 failure attribution', () => {
  it.each([
    [
      { type: 'provider.internal', message: 'internal' },
      'provider_unavailable',
      'provider',
      'managed_provider_unavailable',
    ],
    [
      { type: 'provider.timeout', message: 'Request failed' },
      'timeout',
      'provider',
      'request_timeout',
    ],
    [
      {
        type: 'output-limit',
        message: 'Response still truncated after two output token limit continuations',
      },
      'output_limit',
      'provider',
      'assistant_output_limit',
    ],
    [
      { type: 'tool.result-missing', message: 'Provider did not return a tool result' },
      'provider_unavailable',
      'provider',
      'managed_provider_unavailable',
    ],
    [
      // The response stream had already started, so its status is 200 and the
      // message is the only evidence that a model frame did not decode.
      {
        type: 'provider.invalid-output',
        message: 'Invalid kilo/openai-responses stream event',
        status: 200,
      },
      'provider_unavailable',
      'provider',
      'managed_provider_unavailable',
    ],
    [
      { type: 'unknown', message: 'Request failed', name: 'ContextOverflowError' },
      'context_limit',
      'provider',
      'assistant_context_limit',
    ],
    [
      { type: 'unknown', message: 'Request failed', name: 'MessageOutputLengthError' },
      'output_limit',
      'provider',
      'assistant_output_limit',
    ],
    [
      { type: 'unknown', message: 'Prompt is too long' },
      'context_limit',
      'provider',
      'assistant_context_limit',
    ],
    [
      { type: 'unknown', message: 'Tool calls cutoff by max_tokens' },
      'output_limit',
      'provider',
      'assistant_output_limit',
    ],
    [
      { type: 'provider.invalid-request', message: 'Prompt is too long' },
      'context_limit',
      'provider',
      'assistant_context_limit',
    ],
    [
      { type: 'provider.invalid-request', message: 'Prompt is too long', status: 400 },
      'context_limit',
      'provider',
      'assistant_context_limit',
    ],
    [
      { type: 'provider.invalid-request', message: 'Prompt is too long', status: 413 },
      'context_limit',
      'provider',
      'assistant_context_limit',
    ],
    [
      { type: 'provider.invalid-request', message: 'Tool calls cutoff by max_tokens' },
      'output_limit',
      'provider',
      'assistant_output_limit',
    ],
    [
      { type: 'provider.invalid-request', message: 'Tool calls cutoff by max_tokens', status: 400 },
      'output_limit',
      'provider',
      'assistant_output_limit',
    ],
    [
      { type: 'provider.invalid-request', message: 'Tool calls cutoff by max_tokens', status: 413 },
      'output_limit',
      'provider',
      'assistant_output_limit',
    ],
    [
      { type: 'provider.invalid-request', message: 'Prompt is too long', status: 429 },
      'rate_limited',
      'provider',
      'rate_limited',
    ],
    [{ type: 'tool.execution', message: 'failed' }, 'unknown', 'unknown', 'assistant_unknown'],
    [
      // The runtime's catalog-load sentence with a detail no earlier rule owns.
      // These are the native provider.no-route events that settled as unknown.
      { type: 'provider.no-route', message: catalogFailure('schema') },
      'model_catalog_unavailable',
      'platform',
      'model_catalog_unavailable',
    ],
    [
      { type: 'provider.no-route', message: catalogFailure('HTTP 500') },
      'model_catalog_unavailable',
      'platform',
      'model_catalog_unavailable',
    ],
    [
      // A catalog status with its own cause keeps it.
      { type: 'provider.no-route', message: catalogFailure('HTTP 503') },
      'provider_unavailable',
      'provider',
      'managed_provider_unavailable',
    ],
    [
      { type: 'provider.no-route', message: catalogFailure('HTTP 401') },
      'provider_authentication',
      'platform',
      'managed_provider_authentication',
    ],
    [
      // A construction error that quotes the catalog sentence keeps its own
      // unknown cause; only the whole runtime sentence is a catalog load.
      {
        type: 'provider.no-route',
        message: `Cannot initialize kilo/example: ${catalogFailure('schema')}`,
      },
      'unknown',
      'unknown',
      'assistant_unknown',
    ],
    [
      { type: 'provider.rate-limit', message: 'timeout', status: 503 },
      'provider_unavailable',
      'provider',
      'managed_provider_unavailable',
    ],
    [
      { type: 'provider.auth', message: 'Rate limit reached' },
      'provider_authentication',
      'platform',
      'managed_provider_authentication',
    ],
    [
      { type: 'unknown', message: '[BYOK] Rate limit reached', name: 'ProviderAuthError' },
      'provider_authentication',
      'user',
      'provider_authentication',
    ],
  ] as const)('attributes native %j', (error, assistantReason, responsibility, reason) => {
    const failure = classifyAssistantFailure(nativeTurnError(error), 'managed');
    expect(failure.reason).toBe(assistantReason);
    expect(
      classifyCloudAgentFailure({
        source: 'run',
        stage: 'agent_activity',
        code: 'assistant_error',
        assistantReason: failure.reason,
        providerOwnership: failure.providerOwnership,
      })
    ).toEqual({ responsibility, reason });
  });

  it('keeps v1 message precedence and the existing raw native type diagnostic', () => {
    expect(
      classifyAssistantFailure({ name: 'APIError', data: { statusCode: 503, message: 'timeout' } })
        .reason
    ).toBe('timeout');
    const error = { type: 'tool.execution', message: 'failed' };
    expect(
      publicEventProperties({
        type: 'conversation.event',
        properties: { event: { type: 'session.execution.failed', data: { error } } },
      })
    ).toMatchObject({ event: { data: { error: { type: 'tool.execution' } } } });
    expect(classifyAssistantFailure(nativeTurnError(error)).reason).toBe('unknown');
  });
});

describe('malformed provider stream', () => {
  const MALFORMED_STREAM_MESSAGE = 'Invalid kilo/openai-responses stream event';

  // The runtime's reason message, another managed route, and the error-class
  // prefix its cause chain adds. All of them name a model frame the runtime
  // could not decode, so the cause is the model-serving path.
  it.each([
    ['the observed reason message', MALFORMED_STREAM_MESSAGE],
    ['another managed route', 'Invalid kilo/openrouter stream event'],
    [
      'the runtime error-class prefix',
      `AI.Error.InvalidProviderOutput: ${MALFORMED_STREAM_MESSAGE}`,
    ],
  ])('classifies %s as a provider failure', (_label, text) => {
    for (const source of [
      text,
      { name: 'APIError', data: { statusCode: 200, message: text } },
      nativeTurnError({ type: 'provider.invalid-output', message: text, status: 200 }),
    ]) {
      const failure = classifyAssistantFailure(source, 'managed');
      expect(failure).toEqual({
        reason: 'provider_unavailable',
        providerOwnership: 'managed',
        safeMessage: 'Assistant service is unavailable',
      });
      expect(projectSafeAssistantError(source)).toBe('Assistant service is unavailable');
      expect(classifyAssistantFailure(failure.safeMessage, 'managed')).toEqual(failure);
      expect(
        classifyCloudAgentFailure({
          source: 'run',
          stage: 'agent_activity',
          code: 'assistant_error',
          assistantReason: failure.reason,
          providerOwnership: failure.providerOwnership,
        })
      ).toEqual({ responsibility: 'provider', reason: 'managed_provider_unavailable' });
    }
  });

  // A message that only quotes the sentence, or names a stream event without a
  // runtime route, keeps its own unattributed cause.
  it.each([
    `Request failed: ${MALFORMED_STREAM_MESSAGE}`,
    `${MALFORMED_STREAM_MESSAGE} from the upstream gateway`,
    'Invalid stream event',
    'Invalid kilo/openai-responses stream events',
  ])('keeps the quoted or partial text %s unknown', text => {
    expect(
      classifyAssistantFailure({ name: 'APIError', data: { statusCode: 200, message: text } })
        .reason
    ).toBe('unknown');
  });
});

describe('ChatGPT usage limit', () => {
  const CHATGPT_USAGE_LIMIT_MESSAGE =
    'The ChatGPT usage limit was reached; check usage in ChatGPT settings';

  // The OpenAI stream text (gateway logs), and the two Kilo v2 0.0.0-v2-141 texts
  // for `subscription_sharing_usage_limit_exceeded` and the workspace-admin limit.
  it.each([
    'The ChatGPT user has reached their Subscription Sharing usage limit',
    'ChatGPT usage limit reached. Check ChatGPT Settings → Usage for details.',
    "You've reached the usage limit your ChatGPT workspace admin set for you. Ask them to raise it in the OpenAI Admin Console.",
  ])('classifies %s with a specific safe message', text => {
    for (const source of [
      text,
      { name: 'APIError', data: { message: text } },
      { name: 'APIError', data: { statusCode: 200, message: text } },
      { name: 'APIError', data: { statusCode: 429, message: text } },
      { name: 'APIError', data: { statusCode: 402, message: text } },
    ]) {
      const failure = classifyAssistantFailure(source);
      expect(failure).toEqual({
        reason: 'chatgpt_usage_limit',
        providerOwnership: 'unknown',
        safeMessage: CHATGPT_USAGE_LIMIT_MESSAGE,
      });
      const safeError = projectSafeAssistantError(source);
      expect(safeError).toBe(CHATGPT_USAGE_LIMIT_MESSAGE);
      expect(classifyAssistantFailure(safeError)).toEqual(failure);
    }
  });

  it.each([
    ['Usage limit exceeded', 'rate_limited'],
    ['You have reached your usage limit', 'unknown'],
    ["ChatGPT usage can't be checked right now. Try again later.", 'unknown'],
  ] as const)('does not claim the unrelated text %s', (text, reason) => {
    expect(classifyAssistantFailure(text).reason).toBe(reason);
  });

  it('keeps the gateway credit 402 as insufficient credits', () => {
    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: {
          statusCode: 402,
          message: 'Add credits to continue, or switch to a free model',
          responseBody: JSON.stringify({ error_type: 'usage_limit_exceeded' }),
        },
      }).reason
    ).toBe('insufficient_credits');
  });
});

describe('confirmed account quota', () => {
  const ACCOUNT_QUOTA_MESSAGE = 'The usage limit for this account is reached. Try again later';

  it.each([
    ['the native free-limit type', { type: 'provider.free-limit', message: 'Request failed' }],
    ['the native budget-limit type', { type: 'provider.budget-limit', message: 'Request failed' }],
    [
      'the native model-budget-limit type',
      { type: 'provider.model-budget-limit', message: 'Request failed' },
    ],
    ['the native go-limit type', { type: 'provider.go-limit', message: 'Request failed' }],
    [
      'the gateway account-quota marker',
      {
        name: 'APIError',
        data: {
          statusCode: 429,
          message:
            'Free model usage limit reached. Please try again later, or switch to a paid model or your own API key.',
          responseBody: JSON.stringify({
            error: 'Rate limit exceeded',
            error_type: 'rate_limit_exceeded',
            message:
              'Free model usage limit reached. Please try again later, or switch to a paid model or your own API key.',
            account_quota: true,
          }),
        },
      },
    ],
  ] as const)('classifies %s as a confirmed account quota', (_label, source) => {
    const failure = classifyAssistantFailure(source);
    expect(failure).toEqual({
      reason: 'account_quota_exceeded',
      providerOwnership: 'unknown',
      safeMessage: ACCOUNT_QUOTA_MESSAGE,
    });
    const safeError = projectSafeAssistantError(source);
    expect(safeError).toBe(ACCOUNT_QUOTA_MESSAGE);
    expect(classifyAssistantFailure(safeError)).toEqual(failure);
  });

  it('reads an explicit provider quota code from the error body', () => {
    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: {
          statusCode: 429,
          responseBody: JSON.stringify({
            error: {
              message:
                'You exceeded your current quota, please check your plan and billing details.',
              type: 'insufficient_quota',
              code: 'insufficient_quota',
            },
          }),
        },
      })
    ).toEqual({
      reason: 'account_quota_exceeded',
      providerOwnership: 'unknown',
      safeMessage: ACCOUNT_QUOTA_MESSAGE,
    });
  });

  it('accepts the gateway marker without a known status when the body shape matches', () => {
    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: {
          responseBody: JSON.stringify({
            account_quota: true,
            error_type: 'rate_limit_exceeded',
          }),
        },
      })
    ).toMatchObject({ reason: 'account_quota_exceeded' });
  });

  it.each([
    [
      'a known 500 status',
      { statusCode: 500 },
      { account_quota: true, error_type: 'rate_limit_exceeded' },
      'provider_unavailable',
    ],
    [
      'a body status of 500',
      {},
      { account_quota: true, error_type: 'rate_limit_exceeded', status: 500 },
      'rate_limited',
    ],
    [
      'another error_type',
      { statusCode: 400 },
      { account_quota: true, error_type: 'context_length_exceeded' },
      'invalid_request',
    ],
  ] as const)(
    'does not read the gateway marker with %s as quota evidence',
    (_label, data, body, expected) => {
      expect(
        classifyAssistantFailure({
          name: 'APIError',
          data: { ...data, responseBody: JSON.stringify(body) },
        })
      ).toMatchObject({ reason: expected });
    }
  );

  it.each([
    ['a bare 429', { name: 'APIError', data: { statusCode: 429 } }],
    [
      'a gateway body without the marker',
      {
        name: 'APIError',
        data: {
          statusCode: 429,
          responseBody: JSON.stringify({
            error_type: 'rate_limit_exceeded',
            account_quota: false,
          }),
        },
      },
    ],
  ] as const)('leaves %s unattributed', (_label, source) => {
    const failure = classifyAssistantFailure(source);
    expect(failure.reason).toBe('rate_limited');
    expect(failure.safeMessage).toBe('Assistant request was rate limited');
  });
});

describe('Kilo team catalog failures', () => {
  // Fixed Kilo v2 0.0.0-v2-141 catalog texts. They hold no identifiers, but
  // their advice to select another team does not apply to a Cloud Agent session.
  const ORGANIZATION_MISSING_TEXT =
    'The selected Kilo team is no longer available. Select another team or clear the team selection.';

  it.each(['', 'SessionRunnerModel.ModelUnavailableError: '])(
    'classifies the missing organization text with prefix %j',
    prefix => {
      const source = {
        name: 'UnknownError',
        data: { message: `${prefix}${ORGANIZATION_MISSING_TEXT}` },
      };
      const failure = classifyAssistantFailure(source);
      expect(failure).toEqual({
        reason: 'organization_unavailable',
        providerOwnership: 'unknown',
        safeMessage: 'The organization for this session is not available to this account',
      });
      const safeError = projectSafeAssistantError(source);
      expect(safeError).toBe(failure.safeMessage);
      expect(classifyAssistantFailure(safeError)).toEqual(failure);
    }
  );

  it.each([
    'Not signed in to Kilo Gateway. Sign in to load the team model catalog.',
    "The selected Kilo team conflicts with the team of the Kilo token. Select the token's team or use another token.",
    'This Kilo account has no personal account. Select a team to load its model catalog.',
  ])('classifies the runtime catalog text %s as a catalog failure', text => {
    for (const message of [text, `SessionRunnerModel.ModelUnavailableError: ${text}`]) {
      const failure = classifyAssistantFailure({ name: 'UnknownError', data: { message } });
      expect(failure).toEqual({
        reason: 'model_catalog_unavailable',
        providerOwnership: 'unknown',
        safeMessage: 'The Kilo model catalog could not be loaded',
      });
    }
  });

  it('does not claim a team text inside another failure', () => {
    expect(classifyAssistantFailure(`Request failed: ${ORGANIZATION_MISSING_TEXT}`).reason).toBe(
      'unknown'
    );
  });
});

describe('Unsupported model variant', () => {
  const GENERIC_VARIANT_MESSAGE = 'The selected model does not support the selected variant';

  it.each([
    'Variant unavailable for kilo/example/model-1: thinking',
    'SessionRunnerModel.VariantUnavailableError: Variant unavailable for kilo/example/model-2:free: instant',
    'Variant unavailable for kilo/example/model-1: thinking. Private detail',
  ])('keeps the failure reason without copying details from %s', text => {
    const source = { name: 'UnknownError', data: { message: text } };
    const failure = classifyAssistantFailure(source);
    expect(failure).toEqual({
      reason: 'variant_unsupported',
      providerOwnership: 'unknown',
      safeMessage: GENERIC_VARIANT_MESSAGE,
    });
    const safeError = projectSafeAssistantError(source);
    expect(safeError).toBe(failure.safeMessage);
    expect(classifyAssistantFailure(safeError)).toEqual(failure);
  });

  it('keeps BYOK ownership through the safe message round trip', () => {
    const source = '[BYOK] Variant unavailable for kilo/example/model-1: thinking';
    const failure = classifyAssistantFailure(source);
    expect(failure).toEqual({
      reason: 'variant_unsupported',
      providerOwnership: 'byok',
      safeMessage: GENERIC_VARIANT_MESSAGE,
    });
    const safeError = projectSafeAssistantError(source);
    expect(safeError).toBe(`[BYOK] ${failure.safeMessage}`);
    expect(classifyAssistantFailure(safeError)).toEqual(failure);
  });
});

describe('projectSafeAssistantError', () => {
  it('preserves a specific missing-agent failure without exposing the CLI agent list', () => {
    const error = {
      name: 'UnknownError',
      data: {
        message: 'Agent not found: "foreman". Available agents: code, private-agent-name',
      },
    };
    const message = 'Agent "foreman" was not found in the repository or profile';
    expect(classifyAssistantFailure(error)).toMatchObject({
      reason: 'invalid_request',
      safeMessage: message,
    });
    expect(projectSafeAssistantError(error)).toBe(message);
    expect(projectSafeAssistantError(message)).toBe(message);
    expect(classifyAssistantFailure(message)).toEqual(classifyAssistantFailure(error));
    expect(projectSafeSessionError(error, undefined)).toBe(message);
    expect(projectSafeSdkAssistantError(error)).toEqual({
      name: 'UnknownError',
      data: { message },
    });
    expect(projectSafeAssistantError(projectSafeSdkAssistantError(error))).toBe(message);
    expect(projectSafeAssistantError(`[BYOK] ${message}`)).toBe(`[BYOK] ${message}`);
    expect(
      projectSafeAssistantError({ name: 'UnknownError', data: { message: 'opaque failure' } })
    ).toBe('Assistant request failed');
  });

  it.each(['a', 'a'.repeat(50)])('preserves a bounded missing-agent slug: %s', slug => {
    const error = `Agent not found: "${slug}". Available agents: private-agent-name`;
    const message = `Agent "${slug}" was not found in the repository or profile`;
    expect(missingAgentSlug(error)).toBe(slug);
    expect(projectSafeAssistantError(error)).toBe(message);
    expect(projectSafeSessionError(message, undefined)).toBe(message);
    expect(projectSafeAssistantError(message)).not.toContain('private-agent-name');
  });

  it('recognizes the Kilo v2 execution text without the trailing period', () => {
    const error = {
      name: 'UnknownError',
      data: { message: 'Agent not found: "foreman"' },
    };
    const message = 'Agent "foreman" was not found in the repository or profile';
    expect(missingAgentSlug(error)).toBe('foreman');
    expect(classifyAssistantFailure(error)).toMatchObject({
      reason: 'invalid_request',
      safeMessage: message,
    });
    expect(projectSafeAssistantError(error)).toBe(message);
  });

  it('does not treat a slug followed by other text as a missing agent', () => {
    const error = {
      name: 'UnknownError',
      data: { message: 'Agent not found: "foreman" is not registered' },
    };
    expect(missingAgentSlug(error)).toBeUndefined();
    expect(projectSafeAssistantError(error)).toBe('Assistant request failed');
  });

  it.each(['', 'Foreman', 'fore_man', 'a'.repeat(51), 'foreman\npoison'])(
    'does not expose a malformed or oversized missing-agent slug: %j',
    slug => {
      const raw = `Agent not found: "${slug}". Available agents: private-agent-name`;
      const canonical = `Agent "${slug}" was not found in the repository or profile`;
      for (const error of [raw, canonical]) {
        expect(missingAgentSlug(error)).toBeUndefined();
        expect(projectSafeAssistantError(error)).toBe('Assistant request failed');
      }
    }
  );

  it.each([
    [
      'string',
      'Rate limit exceeded',
      'Rate limit exceeded',
      'rate_limited',
      'Assistant request was rate limited',
    ],
    [
      'nested message ahead of top-level message',
      { data: { message: 'deadline exceeded' }, message: 'Unknown model' },
      'deadline exceeded',
      'timeout',
      'Assistant request timed out',
    ],
    [
      'top-level message',
      { message: 'Unknown model' },
      'Unknown model',
      'model_unavailable',
      'Assistant request failed: model not found',
    ],
    ['null', null, undefined, 'unknown', undefined],
    ['undefined', undefined, undefined, 'unknown', undefined],
    [
      'unrecognized non-null value',
      { code: 'future-error' },
      'Assistant message failed',
      'unknown',
      'Assistant request failed',
    ],
  ] as const)(
    'keeps recognition and classification/raw fallbacks distinct for %s',
    (_name, source, rawDetail, reason, safeProjection) => {
      expect(assistantErrorDetail(source)).toBe(rawDetail);
      expect(classifyAssistantFailure(source).reason).toBe(reason);
      expect(projectSafeAssistantError(source)).toBe(safeProjection);
    }
  );

  it.each([
    'Payment required: insufficient credits',
    'Unknown model',
    'Rate limit exceeded',
    'Provider timeout',
    'Provider authentication failed',
    'Invalid request',
    'Service unavailable',
    'Poolside: Tool calls cutoff by max_tokens',
    'Unrecognized failure',
  ])('preserves classification and BYOK semantics through safe projection: %s', text => {
    for (const message of [text, `[BYOK] ${text}`]) {
      for (const error of [message, { name: 'APIError', data: { message } }]) {
        const failure = classifyAssistantFailure(error);
        const safeError = projectSafeAssistantError(error);

        expect(safeError).toBe(
          failure.providerOwnership === 'byok'
            ? `[BYOK] ${failure.safeMessage}`
            : failure.safeMessage
        );
        expect(classifyAssistantFailure(safeError)).toEqual(failure);
        expect(projectSafeAssistantError(safeError)).toBe(safeError);
      }
    }
  });

  it.each(CLOUD_AGENT_ASSISTANT_FAILURE_REASONS)(
    'round-trips canonical %s messages without losing cause or ownership',
    reason => {
      const message = assistantFailureMessage(reason);
      for (const prefix of ['', '[BYOK] ']) {
        const safeError = projectSafeAssistantError(`${prefix}${message}`);

        expect(safeError).toBe(
          `${prefix}${assistantFailureMessage(reason, prefix ? 'byok' : undefined)}`
        );
        expect(projectSafeAssistantError(safeError)).toBe(safeError);
        for (const providerOwnership of CLOUD_AGENT_PROVIDER_OWNERSHIPS) {
          expect(classifyAssistantFailure(safeError, providerOwnership)).toMatchObject({
            reason,
            safeMessage: assistantFailureMessage(reason, prefix ? 'byok' : providerOwnership),
            providerOwnership: prefix ? 'byok' : providerOwnership,
          });
        }
      }
    }
  );

  it.each([
    ['APIError', 503, 'Assistant service is unavailable'],
    ['APIError', undefined, 'Assistant request failed'],
    ['FutureError', 402, 'Assistant request failed'],
    ['ContextOverflowError', 402, 'The model context limit was exceeded'],
  ] as const)('does not retain private fields from %s', (name, statusCode, expected) => {
    const error = {
      name,
      message: 'outer poison-message',
      data: {
        message: 'Unrecognized failure token=poison-token',
        statusCode,
        responseBody: JSON.stringify({
          error: { message: '[BYOK] insufficient credits', statusCode: 402 },
          prompt: 'poison-prompt',
        }),
        responseHeaders: {
          authorization: 'Bearer poison-header',
          cookie: 'poison-cookie',
          'x-error': 'Unknown model',
        },
        metadata: { message: 'Rate limit exceeded', token: 'poison-metadata' },
      },
    };
    const safeError = projectSafeAssistantError(error);

    expect(safeError).toBe(expected);
    expect(safeError).not.toContain('poison');
    expect(classifyAssistantFailure(safeError).providerOwnership).toBe('unknown');
  });

  it.each([
    [{ name: 'MessageAbortedError', data: { responseBody: 'poison-body' } }, ''],
    ['user-interrupt token=poison-token', ''],
    ['[BYOK] The message was interrupted by the user', '[BYOK] '],
    [
      {
        name: 'MessageAbortedError',
        data: { message: '[BYOK] 401 token=poison-token', responseBody: 'poison-body' },
      },
      '[BYOK] ',
    ],
  ] as const)('preserves interrupt meaning as a safe string: %j', (error, prefix) => {
    const safeError = projectSafeAssistantError(error);

    expect(safeError).toBe(`${prefix}The message was interrupted by the user`);
    expect(isAssistantInterrupt(safeError)).toBe(true);
    expect(classifyAssistantFailureMessage(safeError)).toBe(
      'The message was interrupted by the user'
    );
    expect(projectSafeAssistantError(safeError)).toBe(safeError);
  });

  it.each([
    ['upstream_disconnect', 'provider_disconnect', 'Assistant provider connection was lost'],
    [
      'temporarily_unavailable',
      'gateway_unavailable',
      'Assistant gateway was temporarily unavailable',
    ],
  ] as const)(
    'classifies a gateway error_type=%s as %s without retaining the raw body',
    (errorType, reason, safeMessage) => {
      const error = {
        name: 'APIError',
        data: {
          message: 'gateway failure',
          statusCode: 503,
          responseBody: JSON.stringify({
            error: 'upstream-down',
            error_type: errorType,
            message: 'poison-provider-detail',
          }),
        },
      };

      expect(classifyAssistantFailure(error)).toMatchObject({ reason, safeMessage });
      expect(projectSafeAssistantError(error)).toBe(safeMessage);
      expect(projectSafeAssistantError(error)).not.toContain('poison');
    }
  );

  it('reads the gateway origin ahead of the descriptive body text it produces', () => {
    const timeoutBody = {
      error: 'The upstream provider did not send response headers before the gateway timeout.',
      error_type: 'upstream_disconnect',
      message: 'The upstream provider did not send response headers before the gateway timeout.',
    };
    const error = {
      name: 'APIError',
      data: {
        // What the SDK builds from the response body. It contains "timeout",
        // which the text classifier would otherwise read as a provider timeout.
        message: `Service Unavailable: ${timeoutBody.message}`,
        statusCode: 503,
        responseBody: JSON.stringify(timeoutBody),
      },
    };

    expect(classifyAssistantFailure(error)).toMatchObject({
      reason: 'provider_disconnect',
      safeMessage: 'Assistant provider connection was lost',
    });
    expect(projectSafeAssistantError(error)).toBe('Assistant provider connection was lost');
  });

  it('leaves a non-gateway body to status-based classification', () => {
    const error = {
      name: 'APIError',
      data: {
        statusCode: 503,
        responseBody: JSON.stringify({ error: { message: 'upstream exploded' } }),
      },
    };

    expect(classifyAssistantFailure(error).reason).toBe('provider_unavailable');
  });

  it('lets the gateway origin tag outrank a specific-looking message from its own body', () => {
    const error = {
      name: 'APIError',
      data: {
        message: '[BYOK] insufficient credits',
        statusCode: 503,
        responseBody: JSON.stringify({ error_type: 'temporarily_unavailable' }),
      },
    };

    expect(classifyAssistantFailure(error)).toMatchObject({
      reason: 'gateway_unavailable',
      providerOwnership: 'byok',
    });
  });

  it.each([null, undefined])('omits absent errors: %s', error => {
    expect(projectSafeAssistantError(error)).toBeUndefined();
  });
});

describe('projectSafeSdkAssistantError', () => {
  it.each([
    [
      'ProviderAuthError',
      { providerID: 'poison-provider' },
      {
        name: 'ProviderAuthError',
        data: { providerID: 'unknown', message: 'Assistant request was not authorized' },
      },
    ],
    [
      'UnknownError',
      { ref: 'poison-reference' },
      { name: 'UnknownError', data: { message: 'Assistant request failed' } },
    ],
    [
      'MessageOutputLengthError',
      {},
      { name: 'MessageOutputLengthError', data: { message: 'The model output limit was reached' } },
    ],
    [
      'MessageAbortedError',
      {},
      { name: 'MessageAbortedError', data: { message: 'The message was interrupted by the user' } },
    ],
    [
      'StructuredOutputError',
      { retries: 3 },
      {
        name: 'StructuredOutputError',
        data: { message: 'The model response did not match the required format', retries: 3 },
      },
    ],
    [
      'ContextOverflowError',
      {},
      { name: 'ContextOverflowError', data: { message: 'The model context limit was exceeded' } },
    ],
    [
      'ContentFilterError',
      {},
      {
        name: 'ContentFilterError',
        data: { message: 'The model provider blocked the response under its content policy' },
      },
    ],
    [
      'APIError',
      { statusCode: 429, isRetryable: true },
      {
        name: 'APIError',
        data: { message: 'Assistant request was rate limited', statusCode: 429, isRetryable: true },
      },
    ],
    [
      'APIError',
      { statusCode: 402, isRetryable: false },
      {
        name: 'APIError',
        data: {
          message: 'Assistant request failed: insufficient credits',
          statusCode: 402,
          isRetryable: false,
        },
      },
    ],
  ] as const)(
    'emits only safe SDK fields for %s without losing classification',
    (name, data, expected) => {
      for (const prefix of ['', '[BYOK] ']) {
        const source = {
          name,
          message: 'poison-outer-message',
          data: {
            ...data,
            message: `${prefix}Unrecognized failure poison-message`,
            responseHeaders: { authorization: 'Bearer poison-header', cookie: 'poison-cookie' },
            responseBody: 'poison-body',
            metadata: { token: 'poison-metadata' },
            extra: 'poison-extra',
          },
          extra: 'poison-outer-extra',
        };
        const safeError: AssistantMessage['error'] = projectSafeSdkAssistantError(source);

        expect(safeError).toEqual({
          ...expected,
          data: { ...expected.data, message: `${prefix}${expected.data.message}` },
        });
        expect(sdkAssistantErrorSchema.parse(safeError)).toEqual(safeError);
        expect(classifyAssistantFailure(safeError)).toEqual(classifyAssistantFailure(source));
        expect(projectSafeSdkAssistantError(safeError)).toEqual(safeError);
        expect(JSON.stringify(safeError)).not.toContain('poison');
      }
    }
  );

  it.each([undefined, null, '429', 99, 600, 429.5, NaN, Infinity, -Infinity, {}, []])(
    'drops malformed API status %s without inventing retry semantics',
    statusCode => {
      const safeError = projectSafeSdkAssistantError({
        name: 'APIError',
        data: { message: 'poison-message', statusCode, isRetryable: false },
      });

      expect(safeError).toEqual({
        name: 'APIError',
        data: { message: 'Assistant request failed', isRetryable: false },
      });
      expect(sdkAssistantErrorSchema.parse(safeError)).toEqual(safeError);
    }
  );

  it.each([undefined, null, 'true', 1, {}, []])(
    'falls back safely for invalid API retryability %j while retaining the failure cause',
    isRetryable => {
      const safeError = projectSafeSdkAssistantError({
        name: 'APIError',
        data: { message: 'poison-message', statusCode: 429, isRetryable },
      });

      expect(safeError).toEqual({
        name: 'UnknownError',
        data: { message: 'Assistant request was rate limited' },
      });
      expect(sdkAssistantErrorSchema.parse(safeError)).toEqual(safeError);
    }
  );

  it.each([undefined, null, '3', -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'does not forward invalid structured-output retry counts %s',
    retries => {
      const safeError = projectSafeSdkAssistantError({
        name: 'StructuredOutputError',
        data: { message: 'poison-message', retries },
      });

      expect(safeError).toEqual({
        name: 'UnknownError',
        data: { message: 'The model response did not match the required format' },
      });
      expect(sdkAssistantErrorSchema.parse(safeError)).toEqual(safeError);
    }
  );

  it.each([
    false,
    0,
    'poison-message',
    [],
    {},
    {
      name: 'FutureError',
      data: { message: 'poison-message', statusCode: 402, isRetryable: true },
    },
    { name: ['APIError'], data: { statusCode: 402, isRetryable: true } },
    { name: 'APIError', data: null },
    { name: 'APIError', data: [{ statusCode: 402, isRetryable: true }] },
    { name: 'APIError', data: 'poison-message' },
  ])('normalizes unknown or malformed input into a safe SDK error: %j', source => {
    const safeError = projectSafeSdkAssistantError(source);

    expect(safeError).toEqual({
      name: 'UnknownError',
      data: { message: 'Assistant request failed' },
    });
    expect(sdkAssistantErrorSchema.parse(safeError)).toEqual(safeError);
  });

  it.each(['user-interrupt poison-message', { name: 'MessageAbortedError', data: null }])(
    'preserves interruption in a valid envelope even for incomplete SDK input: %j',
    source => {
      const safeError = projectSafeSdkAssistantError(source);

      expect(safeError).toEqual({
        name: 'MessageAbortedError',
        data: { message: 'The message was interrupted by the user' },
      });
      expect(sdkAssistantErrorSchema.parse(safeError)).toEqual(safeError);
      expect(isAssistantInterrupt(safeError)).toBe(true);
    }
  );

  it.each([null, undefined])('omits absent SDK errors: %s', source => {
    expect(projectSafeSdkAssistantError(source)).toBeUndefined();
  });
});

describe('projectSafeFailure', () => {
  it('projects structured fields while omitting raw failure text', () => {
    const durableState = {
      failureStage: 'agent_activity' as const,
      failureCode: 'assistant_error' as const,
      attempts: 2,
      error: 'Bearer secret-token',
      failureReason: 'provider body with secret-token',
    };

    expect(projectSafeFailure(durableState)).toStrictEqual({
      stage: 'agent_activity',
      code: 'assistant_error',
      attempts: 2,
      message: 'Assistant request failed',
    });
  });

  it('forwards the assistant reason and provider ownership', () => {
    expect(
      projectSafeFailure({
        failureStage: 'agent_activity',
        failureCode: 'assistant_error',
        safeFailureMessage: 'Assistant request was rate limited',
        assistantFailureReason: 'rate_limited',
        providerOwnership: 'byok',
      })
    ).toStrictEqual({
      stage: 'agent_activity',
      code: 'assistant_error',
      message: 'Assistant request was rate limited',
      assistantReason: 'rate_limited',
      providerOwnership: 'byok',
    });
  });

  it('omits the new fields when the source has neither', () => {
    const failure = projectSafeFailure({
      failureStage: 'agent_activity',
      failureCode: 'assistant_error',
    });

    expect(failure).not.toHaveProperty('assistantReason');
    expect(failure).not.toHaveProperty('providerOwnership');
  });

  it('projects a failure carrying only the assistant classification', () => {
    expect(
      projectSafeFailure({ assistantFailureReason: 'rate_limited', providerOwnership: 'managed' })
    ).toStrictEqual({ assistantReason: 'rate_limited', providerOwnership: 'managed' });
  });

  // The producer contract is .strict() and the callback wrapper turns any parse
  // failure into undefined, discarding the entire failure object. Every shape
  // the projection can emit must survive that parse.
  it.each(CLOUD_AGENT_ASSISTANT_FAILURE_REASONS)(
    'emits a payload the strict contract accepts for reason %s',
    assistantFailureReason => {
      for (const providerOwnership of CLOUD_AGENT_PROVIDER_OWNERSHIPS) {
        const failure = projectSafeFailure({
          failureStage: 'agent_activity',
          failureCode: 'assistant_error',
          assistantFailureReason,
          providerOwnership,
        });

        expect(CloudAgentSafeFailureSchema.safeParse(failure).success).toBe(true);
      }
    }
  );

  it.each(CLOUD_AGENT_FAILURE_CODES)('always derives a bounded message for %s', failureCode => {
    const failure = projectSafeFailure({ failureCode });

    expect(failure?.message).toBe(genericFailureMessage(failureCode));
    expect(failure?.message?.length).toBeLessThanOrEqual(SAFE_FAILURE_MESSAGE_MAX_LENGTH);
    expect(SafeFailureProjectionSchema.parse(failure)).toEqual(failure);
  });

  it('names a blocked account instead of a generic failure', () => {
    expect(projectSafeFailure({ failureCode: 'account_blocked' })).toEqual({
      code: 'account_blocked',
      message: 'This account is blocked.',
    });
  });

  it('explains a compute account quota limit with the account action', () => {
    expect(projectSafeFailure({ failureCode: 'compute_account_limit_reached' })).toEqual({
      code: 'compute_account_limit_reached',
      message:
        'The compute account reached its quota limit. Free unused resources or request a quota increase in the compute account, then try again.',
    });
  });

  it('describes no-output failures as a lack of execution progress during the watchdog window', () => {
    expect(projectSafeFailure({ failureCode: 'wrapper_no_output' })?.message).toBe(
      'Agent wrapper made no execution progress during the watchdog window'
    );
  });

  it.each([
    ['git_clone_timeout', 'Repository clone timed out'],
    ['git_authentication_failed', 'Repository authentication failed'],
    ['setup_command_failed', 'Setup command failed'],
    ['workspace_snapshot_start_failed', 'Workspace snapshot could not be restored'],
    ['environment_snapshot_required', 'Sandbox could not start from the environment snapshot'],
    ['workspace_setup_unknown', 'Workspace setup failed'],
  ] as const)('derives an allowlisted message for %s', (failureSubtype, message) => {
    expect(projectSafeFailure({ failureCode: 'workspace_setup_failed', failureSubtype })).toEqual({
      code: 'workspace_setup_failed',
      subtype: failureSubtype,
      message,
    });
  });

  it('names the IP allow list and AWS compute for a blocked clone', () => {
    const failure = projectSafeFailure({
      failureCode: 'workspace_setup_failed',
      failureSubtype: 'git_ip_allow_list_blocked',
    });

    expect(failure?.message).toContain('IP allow list');
    expect(failure?.message).toContain('AWS compute');
  });

  it('includes bounded safe detail without duplicating the generic message', () => {
    expect(
      projectSafeFailure({
        failureCode: 'workspace_setup_failed',
        failureSubtype: 'setup_command_failed',
        safeFailureMessage: 'Setup command failed (exit code 2)',
      })
    ).toEqual({
      code: 'workspace_setup_failed',
      subtype: 'setup_command_failed',
      message: 'Setup command failed (exit code 2)',
    });
  });

  it('combines distinct safe detail with the generic message within the public bound', () => {
    const failure = projectSafeFailure({
      failureCode: 'workspace_setup_failed',
      failureSubtype: 'git_clone_timeout',
      safeFailureMessage: `Safe diagnostic ${'x'.repeat(SAFE_FAILURE_MESSAGE_MAX_LENGTH)}`,
    });

    expect(failure?.message).toMatch(/^Repository clone timed out: Safe diagnostic /);
    expect(failure?.message?.length).toBeLessThanOrEqual(SAFE_FAILURE_MESSAGE_MAX_LENGTH);
    expect(SafeFailureProjectionSchema.parse(failure)).toEqual(failure);
  });

  it('uses an explicitly supplied bounded safe message for non-workspace failures', () => {
    expect(
      projectSafeFailure({
        failureCode: 'assistant_error',
        safeFailureMessage: `Assistant request timed out${'x'.repeat(SAFE_FAILURE_MESSAGE_MAX_LENGTH)}`,
      })
    ).toEqual({
      code: 'assistant_error',
      message: `Assistant request timed out${'x'.repeat(
        SAFE_FAILURE_MESSAGE_MAX_LENGTH - 'Assistant request timed out'.length
      )}`,
    });
  });

  it('rejects invalid subtype, attempts, message bounds, and unknown fields', () => {
    expect(() => SafeFailureProjectionSchema.parse({ subtype: 'not_allowlisted' })).toThrow();
    expect(() => SafeFailureProjectionSchema.parse({ attempts: -1 })).toThrow();
    expect(() =>
      SafeFailureProjectionSchema.parse({
        message: 'x'.repeat(SAFE_FAILURE_MESSAGE_MAX_LENGTH + 1),
      })
    ).toThrow();
    expect(() => SafeFailureProjectionSchema.parse({ error: 'raw secret' })).toThrow();
  });
});

describe('assistantFailureMessage', () => {
  it.each([
    ['insufficient_credits', 'Assistant request failed: insufficient credits'],
    ['rate_limited', 'Assistant request was rate limited'],
    ['model_unavailable', 'Assistant request failed: model not found'],
    ['provider_authentication', 'Assistant request was not authorized'],
    ['provider_unavailable', 'Assistant service is unavailable'],
    ['timeout', 'Assistant request timed out'],
    ['invalid_request', 'Assistant request was invalid'],
    ['context_limit', 'The model context limit was exceeded'],
    ['output_limit', 'The model output limit was reached'],
    ['content_filter', 'The model provider blocked the response under its content policy'],
    ['structured_output', 'The model response did not match the required format'],
    ['unknown', 'Assistant request failed'],
  ] as const)('returns bounded safe wording for %s', (reason, expected) => {
    expect(assistantFailureMessage(reason)).toBe(expected);
    expect(assistantFailureMessage(reason).length).toBeLessThanOrEqual(
      SAFE_FAILURE_MESSAGE_MAX_LENGTH
    );
  });
});

describe('classifyAssistantFailureMessage', () => {
  it.each([
    ['Payment Required: token=secret', 'Assistant request failed: insufficient credits'],
    ['usage_limit_exceeded for account secret', 'Assistant request was rate limited'],
    ['Model not found: private/provider-model', 'Assistant request failed: model not found'],
    ['429 Too Many Requests: provider body', 'Assistant request was rate limited'],
    ['upstream request timed out: private body', 'Assistant request timed out'],
    ['403 Forbidden: private policy', 'Assistant request was not authorized'],
    ['400 invalid request: prompt secret', 'Assistant request was invalid'],
    ['503 Service Unavailable: internal host', 'Assistant service is unavailable'],
    [
      'Poolside: Tool calls cutoff by max_tokens token=secret',
      'The model output limit was reached',
    ],
    ['Tool calls cut off by max_tokens: private body', 'The model output limit was reached'],
    ['provider exploded with token=secret', 'Assistant request failed'],
  ])('maps raw assistant text to allowlisted wording', (source, expected) => {
    const result = classifyAssistantFailureMessage(source);

    expect(result).toBe(expected);
    expect(result).not.toContain('secret');
    expect(result).not.toContain('private');
  });

  it('classifies nested provider errors without returning their source text', () => {
    expect(
      classifyAssistantFailureMessage({
        data: { message: 'deadline exceeded: Bearer private-provider-token' },
      })
    ).toBe('Assistant request timed out');
  });
});

describe('classifyAssistantFailure', () => {
  it('classifies the gateway duration-limit JSON message stored as UnknownError as a timeout', () => {
    const error = {
      name: 'UnknownError',
      data: {
        message: JSON.stringify({
          type: 'api_error',
          message:
            'The response reached the gateway\'s 600-second duration limit and was stopped before it finished. Try lowering the reasoning effort from "max" to "high" or lower to reduce the chance of timeouts. (request id: ...)',
        }),
      },
    };

    expect(classifyAssistantFailure(error)).toEqual({
      reason: 'timeout',
      safeMessage: 'Assistant request timed out',
      providerOwnership: 'unknown',
    });
    expect(projectSafeAssistantError(error)).toBe('Assistant request timed out');
  });

  it('keeps an unrelated UnknownError JSON message mentioning timeouts generic', () => {
    const error = {
      name: 'UnknownError',
      data: {
        message: JSON.stringify({
          type: 'api_error',
          message: 'The provider stopped unexpectedly; retrying may help avoid timeouts.',
        }),
      },
    };

    expect(classifyAssistantFailure(error)).toEqual({
      reason: 'unknown',
      safeMessage: 'Assistant request failed',
      providerOwnership: 'unknown',
    });
    expect(projectSafeAssistantError(error)).toBe('Assistant request failed');
  });

  it.each([
    [
      400,
      'invalid_request',
      'Your provider rejected the request. Check your provider account and settings.',
      '[BYOK] Provider rejected the request: token=poison-token',
      'user',
    ],
    [
      402,
      'insufficient_credits',
      'Assistant request failed: insufficient credits',
      '[BYOK] Your API account has insufficient funds. Please check your billing details with your API provider.',
      'user',
    ],
    [
      403,
      'provider_authentication',
      'Assistant request was not authorized',
      '[BYOK] Your API key does not have permission to access this model. Please check your API key permissions.',
      'user',
    ],
    [
      408,
      'timeout',
      'Assistant request timed out',
      '[BYOK] Your provider rejected the request. Check your provider account and settings.',
      'provider',
    ],
  ] as const)(
    'carries BYOK APIError %s through safe projection, callback facts and responsibility',
    (statusCode, reason, safeMessage, gatewayMessage, responsibility) => {
      for (const sdkMessage of [gatewayMessage, 'Opaque SDK failure: poison-sdk-message']) {
        const error = {
          name: 'APIError',
          data: {
            statusCode,
            message: sdkMessage,
            responseBody: JSON.stringify({
              error: gatewayMessage,
              error_type: 'byok_error',
              message: gatewayMessage,
            }),
          },
        };
        const failure = classifyAssistantFailure(error, 'managed');
        expect(failure).toMatchObject({ reason, providerOwnership: 'byok', safeMessage });
        expect(projectSafeAssistantError(error)).toBe(`[BYOK] ${safeMessage}`);
        expect(projectSafeAssistantError(error)).not.toContain(
          gatewayMessage.slice('[BYOK] '.length)
        );
        expect(classifyAssistantFailure(projectSafeAssistantError(error), 'managed')).toEqual(
          failure
        );

        const callbackFailure = projectSafeFailure({
          failureStage: 'agent_activity',
          failureCode: failure.terminalCode ?? 'assistant_error',
          assistantFailureReason: failure.reason,
          providerOwnership: failure.providerOwnership,
          safeFailureMessage: failure.safeMessage,
        });
        expect(CloudAgentCallbackFailureSchema.parse(callbackFailure)).toEqual(callbackFailure);
        expect(callbackFailure).toMatchObject({
          assistantReason: reason,
          providerOwnership: 'byok',
          message: safeMessage,
        });
        expect(
          classifyCloudAgentFailure({
            source: 'run',
            stage: 'agent_activity',
            code: failure.terminalCode ?? 'assistant_error',
            assistantReason: failure.reason,
            providerOwnership: failure.providerOwnership,
          })
        ).toMatchObject({ responsibility });
        expect(JSON.stringify(callbackFailure)).not.toContain('poison');
        expect(JSON.stringify(callbackFailure)).not.toContain(
          gatewayMessage.slice('[BYOK] '.length)
        );
      }
    }
  );

  it('preserves legacy marker-only BYOK ownership without a structured gateway tag', () => {
    const failure = classifyAssistantFailure(
      {
        name: 'APIError',
        data: { statusCode: 400, message: '[BYOK] Provider rejected the request: poison-message' },
      },
      'managed'
    );

    expect(failure).toEqual({
      reason: 'invalid_request',
      providerOwnership: 'byok',
      safeMessage: 'Your provider rejected the request. Check your provider account and settings.',
    });
  });

  it.each([
    ['[BYOK] Assistant request was invalid', 'invalid_request'],
    ['[BYOK] Assistant service is unavailable', 'provider_unavailable'],
  ] as const)(
    'uses status over nonspecific BYOK wording only with the gateway tag: %s',
    (message, legacyReason) => {
      expect(
        classifyAssistantFailure({
          name: 'APIError',
          data: { statusCode: 408, message },
        })
      ).toMatchObject({ reason: legacyReason, providerOwnership: 'byok' });
      expect(
        classifyAssistantFailure({
          name: 'APIError',
          data: { statusCode: 408, message, responseBody: '{"error_type":"byok_error"}' },
        })
      ).toEqual({
        reason: 'timeout',
        providerOwnership: 'byok',
        safeMessage: 'Assistant request timed out',
      });
    }
  );

  it.each(['managed', 'unknown'] as const)(
    'keeps %s invalid requests generic without a BYOK marker or tag',
    providerOwnership => {
      expect(
        classifyAssistantFailure({ name: 'APIError', data: { statusCode: 400 } }, providerOwnership)
      ).toEqual({
        reason: 'invalid_request',
        safeMessage: 'Assistant request was invalid',
        providerOwnership,
      });
    }
  );

  it.each([
    'not json',
    'null',
    '[]',
    '{"error_type":42}',
    '{"error_type":"constructor"}',
    '{"error_type":"BYOK_ERROR"}',
    '{"metadata":{"error_type":"byok_error"}}',
    JSON.stringify({ error_type: 'byok_error', message: 'x'.repeat(4096) }),
  ])(
    'does not infer BYOK ownership from an unusable or unrecognized gateway body: %s',
    responseBody => {
      expect(
        classifyAssistantFailure(
          {
            name: 'APIError',
            data: { statusCode: 400, responseBody },
          },
          'managed'
        )
      ).toEqual({
        reason: 'invalid_request',
        providerOwnership: 'managed',
        safeMessage: 'Assistant request was invalid',
      });
    }
  );

  it.each([400, 408])('keeps a specific assistant cause ahead of BYOK status %s', statusCode => {
    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: {
          statusCode,
          message: 'The prompt is too long',
          responseBody: '{"error_type":"byok_error"}',
        },
      })
    ).toEqual({
      reason: 'context_limit',
      providerOwnership: 'byok',
      safeMessage: 'The model context limit was exceeded',
    });
  });

  it('keeps an SDK error name ahead of a generic BYOK timeout response', () => {
    expect(
      classifyAssistantFailure({
        name: 'ContextOverflowError',
        data: {
          statusCode: 408,
          message:
            '[BYOK] Your provider rejected the request. Check your provider account and settings.',
          responseBody: '{"error_type":"byok_error"}',
        },
      })
    ).toEqual({
      reason: 'context_limit',
      providerOwnership: 'byok',
      safeMessage: 'The model context limit was exceeded',
    });
  });

  it.each([
    ['ContextOverflowError', 'context_limit', 'The model context limit was exceeded'],
    ['MessageOutputLengthError', 'output_limit', 'The model output limit was reached'],
    [
      'ContentFilterError',
      'content_filter',
      'The model provider blocked the response under its content policy',
    ],
    [
      'StructuredOutputError',
      'structured_output',
      'The model response did not match the required format',
    ],
    ['ProviderAuthError', 'provider_authentication', 'Assistant request was not authorized'],
  ] as const)(
    'retains the precise %s cause through safe projection',
    (name, reason, safeMessage) => {
      expect(classifyAssistantFailure({ name })).toEqual({
        reason,
        safeMessage,
        providerOwnership: 'unknown',
      });

      for (const message of [
        'Unrecognized failure',
        '400 invalid request',
        '503 Service unavailable',
      ]) {
        for (const prefix of ['', '[BYOK] ']) {
          const error = { name, data: { message: `${prefix}${message}`, statusCode: 402 } };
          const failure = classifyAssistantFailure(error);
          const safeError = projectSafeAssistantError(error);

          expect(failure).toEqual({
            reason,
            safeMessage,
            providerOwnership: prefix ? 'byok' : 'unknown',
          });
          expect(safeError).toBe(`${prefix}${safeMessage}`);
          expect(classifyAssistantFailure(safeError)).toEqual(failure);
        }
      }
    }
  );

  it.each([
    [100, 'unknown', undefined],
    [200, 'unknown', undefined],
    [399, 'unknown', undefined],
    [400, 'invalid_request', undefined],
    [401, 'provider_authentication', undefined],
    [402, 'insufficient_credits', 'payment_required'],
    [403, 'provider_authentication', undefined],
    [404, 'invalid_request', undefined],
    [408, 'timeout', undefined],
    [422, 'invalid_request', undefined],
    [429, 'rate_limited', undefined],
    [499, 'invalid_request', undefined],
    [500, 'provider_unavailable', undefined],
    [503, 'provider_unavailable', undefined],
    [504, 'timeout', undefined],
    [599, 'provider_unavailable', undefined],
  ] as const)(
    'uses numeric APIError status %s only when no message cause is known',
    (statusCode, reason, terminalCode) => {
      for (const message of [undefined, 'Unrecognized failure token=poison-token']) {
        const error = { name: 'APIError', data: { statusCode, message } };
        const failure = classifyAssistantFailure(error);
        const safeError = projectSafeAssistantError(error);

        expect(failure).toEqual({
          reason,
          safeMessage: assistantFailureMessage(reason),
          providerOwnership: 'unknown',
          ...(terminalCode === undefined ? {} : { terminalCode }),
        });
        expect(safeError).toBe(assistantFailureMessage(reason));
        expect(classifyAssistantFailure(safeError)).toEqual(failure);
      }
    }
  );

  it.each([undefined, null, true, '402', '503', 99, 600, 503.5, NaN, Infinity, -Infinity, {}, []])(
    'ignores malformed APIError status %s without losing a known message cause',
    statusCode => {
      expect(classifyAssistantFailure({ name: 'APIError', data: { statusCode } })).toEqual({
        reason: 'unknown',
        safeMessage: 'Assistant request failed',
        providerOwnership: 'unknown',
      });
      expect(
        classifyAssistantFailure({
          name: 'APIError',
          data: { statusCode, message: 'Rate limit exceeded' },
        }).reason
      ).toBe('rate_limited');
    }
  );

  it.each([undefined, 'UnknownError', 'FutureError', 'apierror', 402])(
    'does not infer a status cause from unrecognized SDK kind %s',
    name => {
      for (const statusCode of [400, 401, 402, 403, 408, 429, 503, 504]) {
        const error = { name, data: { statusCode } };

        expect(classifyAssistantFailure(error)).toEqual({
          reason: 'unknown',
          safeMessage: 'Assistant request failed',
          providerOwnership: 'unknown',
        });
        expect(projectSafeAssistantError(error)).toBe('Assistant request failed');
      }
    }
  );

  it.each([
    false,
    0,
    '',
    [],
    {},
    { name: 'APIError', data: null },
    { name: 'APIError', data: 402 },
    { name: 'APIError', data: '[BYOK] payment required' },
    { name: 'APIError', data: [{ message: '[BYOK] payment required', statusCode: 402 }] },
    { name: { name: 'ProviderAuthError' }, data: { statusCode: 401 } },
    { name: 'APIError', statusCode: 402, data: { message: 401 } },
  ])('falls back safely for malformed structured errors: %j', error => {
    expect(classifyAssistantFailure(error)).toEqual({
      reason: 'unknown',
      safeMessage: 'Assistant request failed',
      providerOwnership: 'unknown',
    });
    expect(projectSafeAssistantError(error)).toBe('Assistant request failed');
  });

  it.each([null, 402, {}, ['Payment required']])(
    'falls back from non-string SDK message %j to a valid message or status',
    message => {
      const error = { name: 'APIError', data: { message, statusCode: 408 } };

      expect(classifyAssistantFailure(error).reason).toBe('timeout');
      expect(projectSafeAssistantError(error)).toBe('Assistant request timed out');
      expect(classifyAssistantFailure({ ...error, message: 'Unknown model' })).toEqual({
        reason: 'model_unavailable',
        safeMessage: 'Assistant request failed: model not found',
        providerOwnership: 'unknown',
        terminalCode: 'model_missing',
      });
    }
  );

  it('retains safe structured reason and explicit BYOK ownership without source text', () => {
    expect(classifyAssistantFailure('[BYOK] 401 token=secret')).toEqual({
      reason: 'provider_authentication',
      safeMessage: 'Assistant request was not authorized',
      providerOwnership: 'byok',
    });
  });

  it('returns explicit terminal codes for balance and model failures', () => {
    expect(classifyAssistantFailure('402 payment required')).toMatchObject({
      reason: 'insufficient_credits',
      terminalCode: 'payment_required',
    });
    expect(classifyAssistantFailure('unknown model')).toMatchObject({
      reason: 'model_unavailable',
      terminalCode: 'model_missing',
    });
  });

  it.each([
    {
      source: '[BYOK] insufficient credits; unknown model; 429 timeout; token=poisoned-secret',
      reason: 'insufficient_credits',
      terminalCode: 'payment_required',
      safeMessage: 'Assistant request failed: insufficient credits',
    },
    {
      source: '[BYOK] unknown model; 429 timeout; token=poisoned-secret',
      reason: 'model_unavailable',
      terminalCode: 'model_missing',
      safeMessage: 'Assistant request failed: model not found',
    },
    {
      source:
        '[BYOK] Poolside: Tool calls cutoff by max_tokens; 429 timeout; token=poisoned-secret',
      reason: 'output_limit',
      safeMessage: 'The model output limit was reached',
    },
    {
      source: '[BYOK] 429 Too Many Requests; timeout; token=poisoned-secret',
      reason: 'rate_limited',
      safeMessage: 'Assistant request was rate limited',
    },
    {
      source: '[BYOK] deadline exceeded; 403 Forbidden; token=poisoned-secret',
      reason: 'timeout',
      safeMessage: 'Assistant request timed out',
    },
    {
      source: '[BYOK] 401 Unauthorized; token=poisoned-secret',
      reason: 'provider_authentication',
      safeMessage: 'Assistant request was not authorized',
    },
  ])(
    'preserves $reason message precedence over SDK kinds and status',
    ({ source, ...expected }) => {
      const errors = [
        source,
        ...[
          'APIError',
          'ContextOverflowError',
          'MessageOutputLengthError',
          'ContentFilterError',
          'StructuredOutputError',
          'ProviderAuthError',
        ].map(name => ({ name, data: { message: source, statusCode: 500 } })),
      ];
      for (const error of errors) {
        const failure = classifyAssistantFailure(error, 'managed');

        expect(failure).toEqual({ ...expected, providerOwnership: 'byok' });
        expect(JSON.stringify(failure)).not.toContain('poisoned-secret');
        expect(classifyAssistantFailure(projectSafeAssistantError(error), 'managed')).toEqual(
          failure
        );
      }
    }
  );

  it.each([
    ['400 invalid request', 503, 'invalid_request'],
    ['503 Service unavailable', 400, 'provider_unavailable'],
  ] as const)(
    'keeps the known message %s ahead of APIError status %s',
    (message, statusCode, reason) => {
      expect(classifyAssistantFailure({ name: 'APIError', data: { message, statusCode } })).toEqual(
        {
          reason,
          safeMessage: assistantFailureMessage(reason),
          providerOwnership: 'unknown',
        }
      );
    }
  );

  it('does not guess ownership for an unmarked provider outage', () => {
    expect(classifyAssistantFailure('503 Service Unavailable')).toMatchObject({
      reason: 'provider_unavailable',
      providerOwnership: 'unknown',
    });
  });

  // A provider reports an over-long request as an APIError 400. The SDK status
  // fallback used to call every unrecognized 4xx "invalid request", so the
  // transcript told the reporter their request was invalid instead of over the
  // model's context window. Observed in production wrapper logs as
  // `error.error.code=400 error.error.metadata.provider_code=context_length_exceeded`
  // and persisted as `failure_reason=assistant_invalid_request`.
  it.each([
    "The request is 280913 tokens long and exceeds this model's context length of 262144 tokens.",
    "[Nex AGI] The request is 282364 tokens long and exceeds this model's context length of 262144 tokens.",
    "This endpoint's maximum context length is 204800 tokens. However, you requested about 300000 tokens",
    'prompt is too long: 300000 tokens > 200000 maximum',
    'context_length_exceeded',
  ])('classifies an over-long provider request as context_limit: %s', message => {
    for (const source of [
      { name: 'APIError', data: { message, statusCode: 400 } },
      { name: 'APIError', data: { message } },
      message,
    ]) {
      const failure = classifyAssistantFailure(source);

      expect(failure).toEqual({
        reason: 'context_limit',
        safeMessage: 'The model context limit was exceeded',
        providerOwnership: 'unknown',
      });
      expect(projectSafeAssistantError(source)).toBe('The model context limit was exceeded');
      expect(classifyAssistantFailure(projectSafeAssistantError(source))).toEqual(failure);
    }
  });

  // A per-minute rate limit can be phrased with the same "too many tokens"
  // words as a context overflow. The explicit rate-limit wording must win, or
  // the transcript blames the model's context window for a request the user can
  // simply retry.
  it.each([
    'Rate limit reached: too many tokens per minute',
    '429 Too Many Requests: too many tokens',
    'rate limit exceeded: too many tokens per minute',
  ])('classifies rate-limit wording containing "too many tokens" as rate_limited: %s', message => {
    const source = { name: 'APIError', data: { message, statusCode: 429 } };

    expect(classifyAssistantFailure(source)).toEqual({
      reason: 'rate_limited',
      safeMessage: 'Assistant request was rate limited',
      providerOwnership: 'unknown',
    });
    expect(projectSafeAssistantError(source)).toBe('Assistant request was rate limited');
  });

  // A 4xx that merely mentions "context_length" (a field-name validation error)
  // and a 413 payload-size rejection are not context-window overflows. They must
  // keep the invalid-request wording instead of claiming the model's context
  // limit was exceeded.
  it.each([
    ["Invalid value for 'context_length'", 400, 'invalid_request'],
    ['Request Entity Too Large', 413, 'invalid_request'],
  ] as const)(
    'does not classify non-overflow 4xx wording as context_limit: %s',
    (message, statusCode, reason) => {
      const source = { name: 'APIError', data: { message, statusCode } };
      const failure = classifyAssistantFailure(source);

      expect(failure.reason).toBe(reason);
      expect(projectSafeAssistantError(source)).toBe(assistantFailureMessage(reason));
      expect(classifyAssistantFailure(projectSafeAssistantError(source))).toEqual(failure);
    }
  );

  // Observed in production on 2026-09-28: the SDK `APIError` carried no
  // `statusCode`, only the provider `responseBody`. Without reading it these
  // known provider failures collapsed into "Assistant request failed".
  it.each([
    {
      label: 'a 502 provider body',
      responseBody:
        '{"code":502,"message":"Network connection lost.","metadata":{"error_type":"provider_unavailable"}}',
      reason: 'provider_unavailable',
    },
    {
      label: 'a 502 empty-response body',
      responseBody:
        '{"code":502,"message":"Provider returned an empty response","metadata":{"error_type":"provider_unavailable"}}',
      reason: 'provider_unavailable',
    },
    {
      label: 'an invalid stream name',
      responseBody:
        '{"code":"error","message":"Stream error occurred","name":"AI_InvalidResponseDataError"}',
      reason: 'provider_unavailable',
    },
    {
      label: 'a bodyless context-overflow token',
      responseBody: '{"metadata":{"error_type":"context_length_exceeded"}}',
      reason: 'context_limit',
    },
    {
      label: 'a top-level error_type token',
      responseBody: '{"error_type":"rate_limit_exceeded"}',
      reason: 'rate_limited',
    },
  ] as const)('classifies $label in the provider response body', ({ responseBody, reason }) => {
    const error = { name: 'APIError', data: { message: 'opaque provider failure', responseBody } };
    const failure = classifyAssistantFailure(error);

    expect(failure).toEqual({
      reason,
      safeMessage: assistantFailureMessage(reason),
      providerOwnership: 'unknown',
    });
    const safeError = projectSafeAssistantError(error);
    expect(safeError).toBe(assistantFailureMessage(reason));
    expect(classifyAssistantFailure(safeError)).toEqual(failure);
  });

  // Production provider timeouts arrive as an `APIError` with no `statusCode`,
  // only a body whose cause is nested: the root `type` is "error" and the inner
  // `error` carries `type` "timeout" and `code` 504 (numeric or string). The
  // result must be identical to an explicit numeric 504 status, survive the safe
  // projection, and classify identically downstream.
  it('classifies the nested provider timeout envelope exactly like a numeric 504 status', () => {
    const baseline = classifyAssistantFailure({
      name: 'APIError',
      data: { statusCode: 504, message: 'opaque provider failure' },
    });

    expect(baseline).toEqual({
      reason: 'timeout',
      safeMessage: 'Assistant request timed out',
      providerOwnership: 'unknown',
    });

    for (const responseBody of [
      '{"type":"error","error":{"type":"timeout","code":504}}',
      '{"type":"error","error":{"type":"timeout","code":"504"}}',
    ]) {
      const error = {
        name: 'APIError',
        data: { message: 'opaque provider failure', responseBody },
      };
      const failure = classifyAssistantFailure(error);

      expect(failure).toEqual(baseline);

      const safeError = projectSafeAssistantError(error);
      expect(safeError).toBe('Assistant request timed out');
      expect(classifyAssistantFailure(safeError)).toEqual(failure);

      expect(
        classifyCloudAgentFailure({
          source: 'run',
          stage: 'agent_activity',
          code: failure.terminalCode ?? 'assistant_error',
          assistantReason: failure.reason,
          providerOwnership: failure.providerOwnership,
        })
      ).toEqual(
        classifyCloudAgentFailure({
          source: 'run',
          stage: 'agent_activity',
          code: baseline.terminalCode ?? 'assistant_error',
          assistantReason: baseline.reason,
          providerOwnership: baseline.providerOwnership,
        })
      );
    }
  });

  it.each([
    ['a missing root type', '{"error":{"type":"timeout","code":504}}'],
    ['a non-error root type', '{"type":"response","error":{"type":"timeout","code":504}}'],
    ['a missing nested type', '{"type":"error","error":{"code":504}}'],
    [
      'a non-timeout nested type',
      '{"type":"error","error":{"type":"invalid_request_error","code":504}}',
    ],
    ['a missing nested code', '{"type":"error","error":{"type":"timeout"}}'],
    ['an unrelated nested code', '{"type":"error","error":{"type":"timeout","code":429}}'],
    ['an unrelated string nested code', '{"type":"error","error":{"type":"timeout","code":"500"}}'],
    ['a non-object nested error', '{"type":"error","error":"timeout"}'],
    ['a null nested error', '{"type":"error","error":null}'],
    ['a root string code without the nested envelope', '{"type":"error","code":"504"}'],
    ['truncated JSON', '{"type":"error","error":{"type":"timeout","code":504}'],
  ])('does not infer a timeout from %s', (_label, responseBody) => {
    const error = {
      name: 'APIError',
      data: { message: 'opaque provider failure', responseBody },
    };

    expect(classifyAssistantFailure(error)).toEqual({
      reason: 'unknown',
      safeMessage: 'Assistant request failed',
      providerOwnership: 'unknown',
    });
    expect(projectSafeAssistantError(error)).toBe('Assistant request failed');
  });

  it('keeps independently parsed origin and status signals when the nested envelope is malformed', () => {
    // The gateway origin tag survives a malformed nested code field.
    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: {
          message: 'opaque provider failure',
          responseBody:
            '{"error_type":"upstream_disconnect","type":"error","error":{"type":"timeout","code":{}}}',
        },
      }).reason
    ).toBe('provider_disconnect');
    // The body status survives a malformed nested code field.
    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: {
          message: 'opaque provider failure',
          responseBody: '{"type":"error","status":429,"error":{"type":"timeout","code":{}}}',
        },
      }).reason
    ).toBe('rate_limited');
    // The body error name survives a malformed nested type field.
    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: {
          message: 'opaque provider failure',
          responseBody:
            '{"name":"ContentFilterError","type":"error","error":{"type":{},"code":504}}',
        },
      }).reason
    ).toBe('content_filter');
  });

  it.each(['status', 'statusCode', 'code'] as const)(
    'keeps the body %s numeric status ahead of the nested timeout envelope',
    field => {
      const responseBody = JSON.stringify({
        type: 'error',
        [field]: 429,
        error: { type: 'timeout', code: 504 },
      });

      expect(
        classifyAssistantFailure({
          name: 'APIError',
          data: { message: 'opaque provider failure', responseBody },
        }).reason
      ).toBe('rate_limited');
    }
  );

  it('keeps a well-formed direct status outside the mapped range authoritative', () => {
    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: {
          statusCode: 200,
          message: 'opaque provider failure',
          responseBody: NESTED_PROVIDER_TIMEOUT_BODY,
        },
      })
    ).toEqual({
      reason: 'unknown',
      safeMessage: 'Assistant request failed',
      providerOwnership: 'unknown',
    });
  });

  it.each([
    [400, 'invalid_request'],
    [401, 'provider_authentication'],
    [403, 'provider_authentication'],
    [429, 'rate_limited'],
    [503, 'provider_unavailable'],
  ] as const)(
    'keeps direct APIError status %s ahead of the nested timeout envelope',
    (statusCode, reason) => {
      expect(
        classifyAssistantFailure({
          name: 'APIError',
          data: {
            statusCode,
            message: 'opaque provider failure',
            responseBody: NESTED_PROVIDER_TIMEOUT_BODY,
          },
        }).reason
      ).toBe(reason);
    }
  );

  it('keeps the gateway origin tag and body error name ahead of the nested timeout envelope', () => {
    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: {
          message: 'opaque provider failure',
          responseBody:
            '{"error_type":"upstream_disconnect","type":"error","error":{"type":"timeout","code":504}}',
        },
      }).reason
    ).toBe('provider_disconnect');
    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: {
          message: 'opaque provider failure',
          responseBody:
            '{"name":"ContextOverflowError","type":"error","error":{"type":"timeout","code":504}}',
        },
      }).reason
    ).toBe('context_limit');
  });

  it.each(['managed', 'byok', 'unknown'] as const)(
    'preserves %s provider ownership for the nested timeout envelope',
    providerOwnership => {
      const error = {
        name: 'APIError',
        data: { message: 'opaque provider failure', responseBody: NESTED_PROVIDER_TIMEOUT_BODY },
      };
      const failure = classifyAssistantFailure(error, providerOwnership);

      expect(failure).toEqual({
        reason: 'timeout',
        safeMessage: 'Assistant request timed out',
        providerOwnership,
      });
      expect(projectSafeAssistantError(error)).toBe('Assistant request timed out');
    }
  );

  it('does not overwrite structured BYOK ownership with the nested timeout cause', () => {
    const error = {
      name: 'APIError',
      data: {
        message: 'opaque provider failure',
        responseBody:
          '{"error_type":"byok_error","type":"error","error":{"type":"timeout","code":504}}',
      },
    };

    expect(classifyAssistantFailure(error, 'managed')).toEqual({
      reason: 'timeout',
      safeMessage: 'Assistant request timed out',
      providerOwnership: 'byok',
    });
    expect(projectSafeAssistantError(error)).toBe('[BYOK] Assistant request timed out');
  });

  it('ignores a nested timeout envelope larger than the 64 KiB response-body cap', () => {
    const responseBody = JSON.stringify({
      type: 'error',
      error: { type: 'timeout', code: 504 },
      padding: 'x'.repeat(64 * 1024),
    });
    expect(responseBody.length).toBeGreaterThan(64 * 1024);

    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: { message: 'opaque provider failure', responseBody },
      })
    ).toEqual({
      reason: 'unknown',
      safeMessage: 'Assistant request failed',
      providerOwnership: 'unknown',
    });
  });

  it('does not retain nested timeout envelope text in the safe projection', () => {
    const responseBody = JSON.stringify({
      type: 'error',
      error: { type: 'timeout', code: 504, message: 'poison-provider-detail' },
      message: 'poison-root-detail',
    });
    const error = {
      name: 'APIError',
      data: { message: 'opaque provider failure', responseBody },
    };
    const failure = classifyAssistantFailure(error);
    const safeError = projectSafeAssistantError(error);

    expect(failure.reason).toBe('timeout');
    expect(safeError).toBe('Assistant request timed out');
    expect(safeError).not.toContain('poison');
    expect(JSON.stringify(failure)).not.toContain('poison');
  });

  it('keeps a valid error_type when a sibling field is malformed', () => {
    const error = {
      name: 'APIError',
      data: {
        message: 'opaque provider failure',
        responseBody: '{"error_type":"rate_limit_exceeded","status":"weird"}',
      },
    };

    expect(classifyAssistantFailure(error).reason).toBe('rate_limited');
  });

  it('prefers the explicit statusCode over the response body', () => {
    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: {
          statusCode: 429,
          responseBody: '{"code":502,"metadata":{"error_type":"provider_unavailable"}}',
        },
      }).reason
    ).toBe('rate_limited');
  });

  it.each(['not json', '', '[]', 'null'])('ignores an unusable response body: %j', responseBody => {
    expect(
      classifyAssistantFailure({
        name: 'APIError',
        data: { message: 'opaque provider failure', responseBody },
      })
    ).toEqual({
      reason: 'unknown',
      safeMessage: 'Assistant request failed',
      providerOwnership: 'unknown',
    });
  });
});

// A direct provider 499 can still carry the gateway's bounded, recognized
// `upstream_error` origin. The numeric 4xx fallback classified the 499 itself as
// an invalid request before reading that token, so a model-serving failure was
// reported as a user/platform defect (`assistant_invalid_request`). The
// recognized origin must win for this exact envelope, while plain 400/422,
// unrecognized 499 bodies and bounded parsing keep the status-derived result.
describe('direct 499 with a recognized upstream_error body', () => {
  const upstreamErrorBody = JSON.stringify({ error_type: 'upstream_error' });
  const envelope = (responseBody: string | undefined, message = 'synthetic') => ({
    name: 'APIError',
    data: { statusCode: 499, message, responseBody },
  });

  it('classifies a managed 499 carrying a recognized upstream_error as a provider failure', () => {
    const error = envelope(upstreamErrorBody);
    const failure = classifyAssistantFailure(error, 'managed');

    expect(failure).toEqual({
      reason: 'provider_unavailable',
      providerOwnership: 'managed',
      safeMessage: 'Assistant service is unavailable',
    });
    expect(failure).not.toHaveProperty('terminalCode');
    expect(projectSafeAssistantError(error)).toBe('Assistant service is unavailable');

    const callbackFailure = projectSafeFailure({
      failureStage: 'agent_activity',
      failureCode: failure.terminalCode ?? 'assistant_error',
      assistantFailureReason: failure.reason,
      providerOwnership: failure.providerOwnership,
      safeFailureMessage: failure.safeMessage,
    });
    expect(CloudAgentCallbackFailureSchema.parse(callbackFailure)).toEqual(callbackFailure);
    expect(callbackFailure).toMatchObject({
      code: 'assistant_error',
      assistantReason: 'provider_unavailable',
      providerOwnership: 'managed',
      message: 'Assistant service is unavailable',
    });

    // The model-serving path is one `provider` bucket: our gateway and the
    // upstream provider are indistinguishable here, so a managed outage stays
    // provider responsibility and never counts as a platform defect.
    expect(
      classifyCloudAgentFailure({
        source: 'run',
        stage: 'agent_activity',
        code: failure.terminalCode ?? 'assistant_error',
        assistantReason: failure.reason,
        providerOwnership: failure.providerOwnership,
      })
    ).toEqual({ responsibility: 'provider', reason: 'managed_provider_unavailable' });
  });

  it('keeps explicit BYOK ownership while correcting the 499 origin', () => {
    const error = envelope(upstreamErrorBody, '[BYOK] synthetic');
    const failure = classifyAssistantFailure(error, 'managed');

    expect(failure).toEqual({
      reason: 'provider_unavailable',
      providerOwnership: 'byok',
      safeMessage: 'Assistant service is unavailable',
    });
    expect(failure).not.toHaveProperty('terminalCode');
    expect(projectSafeAssistantError(error)).toBe('[BYOK] Assistant service is unavailable');

    expect(
      classifyCloudAgentFailure({
        source: 'run',
        stage: 'agent_activity',
        code: 'assistant_error',
        assistantReason: failure.reason,
        providerOwnership: failure.providerOwnership,
      })
    ).toEqual({ responsibility: 'provider', reason: 'provider_unavailable' });
  });

  it.each([
    ['upstream_disconnect', 'provider_disconnect', 'Assistant provider connection was lost'],
    [
      'temporarily_unavailable',
      'gateway_unavailable',
      'Assistant gateway was temporarily unavailable',
    ],
  ] as const)(
    'keeps existing gateway origin handling for a 499 tagged %s',
    (errorType, reason, safeMessage) => {
      expect(
        classifyAssistantFailure(envelope(JSON.stringify({ error_type: errorType })), 'managed')
      ).toMatchObject({ reason, safeMessage });
    }
  );

  it.each([
    ['plain 499 without a body', undefined],
    ['499 with an unrecognized body token', JSON.stringify({ error_type: 'unrecognized_token' })],
    ['499 with a malformed body', 'not json'],
    [
      '499 with an oversized upstream_error body',
      JSON.stringify({ error_type: 'upstream_error', pad: 'x'.repeat(70_000) }),
    ],
  ])('preserves the status-derived invalid request for %s', (_label, responseBody) => {
    const failure = classifyAssistantFailure(envelope(responseBody), 'managed');

    expect(failure).toEqual({
      reason: 'invalid_request',
      providerOwnership: 'managed',
      safeMessage: 'Assistant request was invalid',
    });
  });

  it.each([400, 422])(
    'does not reinterpret a %s carrying a recognized upstream_error body',
    statusCode => {
      const error = {
        name: 'APIError',
        data: { statusCode, message: 'synthetic', responseBody: upstreamErrorBody },
      };

      expect(classifyAssistantFailure(error, 'managed')).toEqual({
        reason: 'invalid_request',
        providerOwnership: 'managed',
        safeMessage: 'Assistant request was invalid',
      });
    }
  );
});

describe('isAssistantInterrupt', () => {
  it('recognizes MessageAbortedError and user-interrupt text', () => {
    expect(
      isAssistantInterrupt({ name: 'MessageAbortedError', data: { message: 'aborted' } })
    ).toBe(true);
    expect(isAssistantInterrupt('user-interrupt')).toBe(true);
    expect(isAssistantInterrupt('The message was interrupted by the user')).toBe(true);
    expect(isAssistantInterrupt('provider exploded')).toBe(false);
  });

  it('maps abort errors to the user-interrupt safe message', () => {
    expect(
      classifyAssistantFailureMessage({
        name: 'MessageAbortedError',
        data: { message: 'aborted mid-tool' },
      })
    ).toBe('The message was interrupted by the user');
  });
});
