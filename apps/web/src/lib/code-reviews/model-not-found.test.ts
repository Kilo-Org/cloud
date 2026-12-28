import { isModelNotFoundFailure } from './model-not-found';

describe('isModelNotFoundFailure', () => {
  it('classifies the structured terminal reason regardless of error message', () => {
    expect(isModelNotFoundFailure('model_not_found', undefined)).toBe(true);
    expect(isModelNotFoundFailure('model_not_found', 'Repository not found')).toBe(true);
    expect(isModelNotFoundFailure('model_not_found', null)).toBe(true);
  });

  it('matches model-not-found messages case-insensitively with flexible whitespace', () => {
    expect(isModelNotFoundFailure(null, 'Model not found: kilo/retired-model')).toBe(true);
    expect(isModelNotFoundFailure(null, 'MODEL   NOT   FOUND: x')).toBe(true);
    expect(isModelNotFoundFailure(null, 'error: model\tnot\nfound')).toBe(true);
  });

  it('does not match generic not-found messages or partial words', () => {
    expect(isModelNotFoundFailure(null, 'Repository not found')).toBe(false);
    expect(isModelNotFoundFailure(null, 'Session not found')).toBe(false);
    expect(isModelNotFoundFailure(null, 'supermode not found')).toBe(false);
    expect(isModelNotFoundFailure(null, 'model not foundxyz')).toBe(false);
    expect(isModelNotFoundFailure(undefined, undefined)).toBe(false);
    expect(isModelNotFoundFailure('timeout', null)).toBe(false);
  });
});
