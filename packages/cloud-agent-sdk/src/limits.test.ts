import { CLOUD_AGENT_PROMPT_MAX_LENGTH as SHARED_CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/app-shared/cloud-agent';
import {
  CLOUD_AGENT_PROMPT_MAX_LENGTH,
  PREPARATION_OUTPUT_TAIL_MAX_BYTES,
  PREPARATION_SNAPSHOT_TIMESTAMP_MAX,
} from './limits';

describe('CLOUD_AGENT_PROMPT_MAX_LENGTH', () => {
  it('re-exports the shared cloud-agent prompt limit without drifting', () => {
    expect(CLOUD_AGENT_PROMPT_MAX_LENGTH).toBe(SHARED_CLOUD_AGENT_PROMPT_MAX_LENGTH);
    expect(CLOUD_AGENT_PROMPT_MAX_LENGTH).toBe(100_000);
  });
});

describe('shared preparation limits', () => {
  it('keeps the wire and worker preparation bounds aligned', () => {
    expect(PREPARATION_OUTPUT_TAIL_MAX_BYTES).toBe(65_536);
    expect(PREPARATION_SNAPSHOT_TIMESTAMP_MAX).toBe(8_640_000_000_000_000);
  });
});
