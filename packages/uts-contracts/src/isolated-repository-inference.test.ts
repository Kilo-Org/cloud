import { describe, expect, it } from 'vitest';
import {
  ISOLATED_REPOSITORY_GATEWAY_PREFIX,
  ISOLATED_REPOSITORY_INFERENCE_MODEL,
  ISOLATED_REPOSITORY_INFERENCE_OPERATIONS,
  ISOLATED_REPOSITORY_INFERENCE_PREFIX,
  isolatedRepositoryInferenceOperation,
} from './isolated-repository-inference';

describe('isolated repository inference contract', () => {
  it('pins the canonical model and route prefixes', () => {
    expect(ISOLATED_REPOSITORY_INFERENCE_MODEL).toBe('anthropic/claude-sonnet-4.6');
    expect(ISOLATED_REPOSITORY_INFERENCE_PREFIX).toBe('/api/isolated-repository-inference');
    expect(ISOLATED_REPOSITORY_GATEWAY_PREFIX).toBe('/api/v1/isolated');
  });

  it.each(ISOLATED_REPOSITORY_INFERENCE_OPERATIONS)('accepts the %s operation', operation => {
    expect(
      isolatedRepositoryInferenceOperation(`${ISOLATED_REPOSITORY_GATEWAY_PREFIX}/${operation}`)
    ).toBe(operation);
  });

  it.each([
    '/api/v1/isolated',
    '/api/v1/isolated/',
    '/api/v1/isolated/chat/completions/extra',
    '/api/v1/isolated/embeddings',
    '/api/v1/isolated/messages?stream=true',
    '/api/v1/isolated/messages/',
    '/api/isolated-repository-inference/messages',
    'api/v1/isolated/messages',
  ])('rejects %s', path => {
    expect(isolatedRepositoryInferenceOperation(path)).toBeNull();
  });
});
