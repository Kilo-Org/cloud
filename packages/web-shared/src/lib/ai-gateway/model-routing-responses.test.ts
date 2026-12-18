import { describe, it, expect, beforeEach } from '@jest/globals';

const mockedWarnExceptInTest = jest.fn();
const mockedErrorExceptInTest = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  warnExceptInTest: (...args: unknown[]) => mockedWarnExceptInTest(...args),
  errorExceptInTest: (...args: unknown[]) => mockedErrorExceptInTest(...args),
}));

import { unknownModelResponse } from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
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
