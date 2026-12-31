import {
  BYOK_INVALID_REQUEST_MESSAGE,
  CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES,
  CLOUD_AGENT_EXECUTION_STOPPED_MESSAGES,
  cloudAgentExecutionStoppedMessage,
  cloudAgentMissingAgentMessage,
} from '@kilocode/app-shared/cloud-agent-error';
import type { CloudAgentAssistantFailureReason } from '@kilocode/worker-utils/cloud-agent-failure';
import { describe, expect, it } from 'vitest';
import {
  assistantFailureMessage,
  executionStoppedMessage,
  missingAgentSlug,
} from './assistant-failure.js';

describe('assistant failure message mirror parity', () => {
  it('uses the same copy as the canonical contract', () => {
    for (const [reason, message] of Object.entries(CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES)) {
      expect(assistantFailureMessage(reason as CloudAgentAssistantFailureReason)).toBe(message);
    }
    expect(assistantFailureMessage('invalid_request', 'byok')).toBe(BYOK_INVALID_REQUEST_MESSAGE);
  });

  it('uses the same execution-stopped copy as the canonical contract', () => {
    for (const [reason, message] of Object.entries(CLOUD_AGENT_EXECUTION_STOPPED_MESSAGES)) {
      expect(
        executionStoppedMessage(reason as keyof typeof CLOUD_AGENT_EXECUTION_STOPPED_MESSAGES)
      ).toBe(message);
    }
    for (const detail of [
      ...Object.values(CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES),
      BYOK_INVALID_REQUEST_MESSAGE,
    ]) {
      expect(executionStoppedMessage('no_progress', detail)).toBe(
        cloudAgentExecutionStoppedMessage('no_progress', detail)
      );
    }
  });

  it('uses the same missing-agent format as the canonical contract', () => {
    for (const slug of ['a', 'foreman', 'a'.repeat(50)]) {
      expect(missingAgentSlug(cloudAgentMissingAgentMessage(slug))).toBe(slug);
    }
  });
});
