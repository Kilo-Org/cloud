import {
  BYOK_INVALID_REQUEST_MESSAGE,
  CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES,
} from '@kilocode/app-shared/cloud-agent-error';
import type { CloudAgentAssistantFailureReason } from '@kilocode/worker-utils/cloud-agent-failure';
import { describe, expect, it } from 'vitest';
import { assistantFailureMessage } from './assistant-failure.js';

describe('assistant failure message mirror parity', () => {
  it('uses the same copy as the canonical contract', () => {
    for (const [reason, message] of Object.entries(CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES)) {
      expect(assistantFailureMessage(reason as CloudAgentAssistantFailureReason)).toBe(message);
    }
    expect(assistantFailureMessage('invalid_request', 'byok')).toBe(BYOK_INVALID_REQUEST_MESSAGE);
  });
});
