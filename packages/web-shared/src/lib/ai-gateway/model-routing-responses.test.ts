import { describe, it, expect, beforeEach } from '@jest/globals';

const mockedWarnExceptInTest = jest.fn();
const mockedErrorExceptInTest = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  warnExceptInTest: (...args: unknown[]) => mockedWarnExceptInTest(...args),
  errorExceptInTest: (...args: unknown[]) => mockedErrorExceptInTest(...args),
}));

import {
  allowedInferenceProviders,
  inferenceProvidersNotAllowedResponse,
  unknownModelResponse,
} from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';

describe('unknownModelResponse', () => {
  beforeEach(() => {
    mockedWarnExceptInTest.mockClear();
    mockedErrorExceptInTest.mockClear();
  });

  it('returns a 404 model_not_found response and logs at warn level only', async () => {
    const response = unknownModelResponse('vendor/missing-model');

    expect(response.status).toBe(404);
    const error =
      `The requested model 'vendor/missing-model' does not exist. ` +
      `Please use an exact model id as listed on /api/gateway/models. ` +
      `If this is a newly released model, please try again in a few minutes.`;
    expect(await response.json()).toEqual({
      error,
      error_type: ProxyErrorType.model_not_found,
      message: error,
    });
    expect(mockedWarnExceptInTest).toHaveBeenCalledTimes(1);
    expect(mockedWarnExceptInTest).toHaveBeenCalledWith(`[unknownModelResponse] ${error}`);
    expect(mockedErrorExceptInTest).not.toHaveBeenCalled();
  });
});

describe('allowedInferenceProviders', () => {
  it('treats empty only lists as unrestricted and intersects non-empty lists across configs', () => {
    expect(
      allowedInferenceProviders(['openai', 'Amazon-Bedrock', 'azure'], { only: [] }, undefined)
    ).toEqual(['openai', 'Amazon-Bedrock', 'azure']);
    expect(
      allowedInferenceProviders(
        ['openai', 'Amazon-Bedrock', 'azure'],
        { only: ['bedrock', 'openai'] },
        { only: ['amazon-bedrock', 'azure'], ignore: ['azure'] }
      )
    ).toEqual(['Amazon-Bedrock']);
  });

  it('matches aliases and case canonically and lets endpoint ignores leave providers eligible', () => {
    expect(
      allowedInferenceProviders(['together', 'togetherai', 'openai'], {
        only: [' Togetherai ', 'openai'],
        ignore: ['openai/turbo'],
      })
    ).toEqual(['together', 'togetherai', 'openai']);
  });
});

describe('inferenceProvidersNotAllowedResponse', () => {
  it('returns a 404 provider_not_allowed response with self-serve and admin guidance', async () => {
    const response = inferenceProvidersNotAllowedResponse(['azure', 'openai']);

    expect(response.status).toBe(404);
    const error =
      'No eligible provider can serve the selected model. Select another model, update your ' +
      'provider routing settings, or ask an organization admin to enable provider: azure, openai.';
    expect(await response.json()).toEqual({
      error,
      error_type: ProxyErrorType.provider_not_allowed,
      message: error,
    });
    expect(error).not.toContain('Please enable provider');
  });

  it('returns a 404 provider_not_allowed response without provider names when none are known', async () => {
    const response = inferenceProvidersNotAllowedResponse([]);

    expect(response.status).toBe(404);
    const error =
      'No eligible provider can serve the selected model. Select another model or update your ' +
      'provider routing settings.';
    expect(await response.json()).toEqual({
      error,
      error_type: ProxyErrorType.provider_not_allowed,
      message: error,
    });
  });
});
