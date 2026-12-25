import { MAX_GITHUB_LEGACY_GRAPHQL_BYTES } from '@kilocode/worker-utils/scm-capability-contract';
import { describe, expect, it } from 'vitest';
import { MAX_SIGNED_COMMIT_GRAPHQL_BYTES } from '../../wrapper/src/github-signed-commit-limits.js';

describe('github signed commit parity', () => {
  it('uses the same GraphQL body limit as the canonical SCM contract', () => {
    expect(MAX_SIGNED_COMMIT_GRAPHQL_BYTES).toBe(MAX_GITHUB_LEGACY_GRAPHQL_BYTES);
  });
});
