import { describe, expect, it } from 'vitest';
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/app-shared/cloud-agent';
import { Limits } from './schema';

describe('Limits.MAX_PROMPT_LENGTH', () => {
  it('matches the shared cloud-agent prompt limit', () => {
    expect(Limits.MAX_PROMPT_LENGTH).toBe(CLOUD_AGENT_PROMPT_MAX_LENGTH);
    expect(Limits.MAX_PROMPT_LENGTH).toBe(100_000);
  });
});
