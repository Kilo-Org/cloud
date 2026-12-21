import { CLOUD_AGENT_PROMPT_MAX_LENGTH as SHARED_CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/app-shared/cloud-agent';
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from './limits';

describe('CLOUD_AGENT_PROMPT_MAX_LENGTH', () => {
  it('re-exports the shared cloud-agent prompt limit without drifting', () => {
    expect(CLOUD_AGENT_PROMPT_MAX_LENGTH).toBe(SHARED_CLOUD_AGENT_PROMPT_MAX_LENGTH);
    expect(CLOUD_AGENT_PROMPT_MAX_LENGTH).toBe(100_000);
  });
});
