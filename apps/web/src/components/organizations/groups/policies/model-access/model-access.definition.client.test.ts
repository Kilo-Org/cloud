import { describe, expect, it } from '@jest/globals';
import { modelAccessPolicyClientDefinition } from './model-access.definition.client';

const { summarize } = modelAccessPolicyClientDefinition;

describe('model access policy labels', () => {
  it('says that a group policy without grants adds nothing', () => {
    const none = { type: 'model_access', data: { mode: 'none' } } as const;
    expect(summarize(none, 'group')).toBe('No additional access');
    expect(summarize(none, 'default')).toBe('No model access');
  });
});
