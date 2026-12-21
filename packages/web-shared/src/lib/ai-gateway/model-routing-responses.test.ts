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

describe('allowedInferenceProviders', () => {
  it('treats an absent or empty only list as no restriction', () => {
    expect(allowedInferenceProviders(['openai', 'anthropic'], { only: [] })).toEqual([
      'openai',
      'anthropic',
    ]);
    expect(allowedInferenceProviders(['openai', 'anthropic'], {})).toEqual(['openai', 'anthropic']);
  });

  it('rejects a non-empty only list that matches no provider', () => {
    expect(allowedInferenceProviders(['openai'], { only: ['anthropic'] })).toEqual([]);
  });

  it('matches mixed-case and cross-gateway provider spellings', () => {
    expect(
      allowedInferenceProviders(['amazon-bedrock', 'google-vertex', 'openai'], {
        only: ['Bedrock', 'GOOGLE-VERTEX'],
      })
    ).toEqual(['amazon-bedrock', 'google-vertex']);
    expect(allowedInferenceProviders(['together', 'openai'], { ignore: ['togetherai'] })).toEqual([
      'openai',
    ]);
  });

  it('normalizes slash-suffixed only entries and ignores endpoint-scoped ignores', () => {
    expect(allowedInferenceProviders(['deepinfra'], { only: ['deepinfra/turbo'] })).toEqual([
      'deepinfra',
    ]);
    expect(
      allowedInferenceProviders(['deepinfra', 'openai'], { ignore: ['deepinfra/turbo'] })
    ).toEqual(['deepinfra', 'openai']);
    expect(allowedInferenceProviders(['deepinfra/turbo'], { ignore: ['deepinfra/turbo'] })).toEqual(
      ['deepinfra/turbo']
    );
  });

  it('requires every provider config to allow the provider', () => {
    expect(
      allowedInferenceProviders(
        ['openai', 'azure'],
        { only: ['openai', 'azure'] },
        { ignore: ['Azure'] }
      )
    ).toEqual(['openai']);
  });
});
