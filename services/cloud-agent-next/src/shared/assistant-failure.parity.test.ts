import {
  BYOK_INVALID_REQUEST_MESSAGE,
  CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES,
  CLOUD_AGENT_EXECUTION_STOPPED_MESSAGES,
  type CloudAgentExecutionStoppedReason,
  cloudAgentExecutionStoppedMessage,
  cloudAgentMissingAgentMessage,
} from '@kilocode/app-shared/cloud-agent-error';
import type { CloudAgentAssistantFailureReason } from '@kilocode/worker-utils/cloud-agent-failure';
import { describe, expect, it } from 'vitest';
import {
  assistantFailureMessage,
  executionStoppedMessage,
  projectSafeAssistantError,
  projectSafeSessionError,
} from './assistant-failure.js';

describe('assistant failure message mirror parity', () => {
  it('uses the same copy as the canonical contract', () => {
    for (const [reason, message] of Object.entries(CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES)) {
      expect(assistantFailureMessage(reason as CloudAgentAssistantFailureReason)).toBe(message);
    }
    expect(assistantFailureMessage('invalid_request', 'byok')).toBe(BYOK_INVALID_REQUEST_MESSAGE);
  });

  it('uses the same execution-stopped copy and retry format as the canonical contract', () => {
    const reasons = Object.keys(
      CLOUD_AGENT_EXECUTION_STOPPED_MESSAGES
    ) as CloudAgentExecutionStoppedReason[];
    for (const reason of reasons) {
      expect(executionStoppedMessage(reason)).toBe(CLOUD_AGENT_EXECUTION_STOPPED_MESSAGES[reason]);
      expect(executionStoppedMessage(reason)).toBe(cloudAgentExecutionStoppedMessage(reason));
    }
    const retryMessages = [
      ...Object.values(CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES),
      BYOK_INVALID_REQUEST_MESSAGE,
      'The Kilo model catalog could not be loaded (network error)',
      'The Kilo model catalog could not be loaded (unreadable response)',
      'The Kilo model catalog could not be loaded (HTTP error)',
      'The Kilo model catalog could not be loaded (HTTP 404)',
    ];
    for (const reason of ['no_progress', 'execution_limit'] as const) {
      for (const retryMessage of retryMessages) {
        const message = executionStoppedMessage(reason, retryMessage);
        expect(message).toBe(cloudAgentExecutionStoppedMessage(reason, retryMessage));
        expect(projectSafeSessionError(message, reason)).toBe(message);
      }
    }
  });

  it('uses the same missing-agent sentence as the canonical contract', () => {
    for (const slug of ['a', 'foreman', 'a'.repeat(50)]) {
      expect(
        projectSafeAssistantError(
          `Agent not found: "${slug}". Available agents: private-agent-name`
        )
      ).toBe(cloudAgentMissingAgentMessage(slug));
    }
  });
});
