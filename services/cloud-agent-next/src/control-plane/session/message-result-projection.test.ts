import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  CLOUD_AGENT_FAILURE_CODES,
  CloudAgentSafeFailureSchema,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { isTerminalFailureRetryable } from '../../session/terminal-error-projector.js';
import type { PreparationAttempt } from '../../shared/protocol.js';
import { projectMessageResult } from './message-result-projection.js';
import type { SessionMessage } from './messages.js';
import { projectSettledMessageFailure } from './reports.js';
import { setupCommandLabel } from './setup-command-label.js';

const completedMessage = {
  messageId: 'msg_prompt',
  intent: {
    messageId: 'msg_prompt',
    agent: { mode: 'code', model: 'kilo/fake-deterministic' },
    turn: { type: 'prompt', prompt: 'Hello' },
  },
  state: 'completed',
  createdAt: 1,
  acceptedAt: 2,
  settledAt: 3,
  reason: null,
} satisfies SessionMessage;

const resultInput = {
  cloudAgentSessionId: 'workspace_test',
  readAssistantText: () => undefined,
  readPreparation: () => null,
};

describe('projectMessageResult', () => {
  it('reads the stored final answer and includes the gate result and branch', () => {
    const readAssistantText = vi.fn(() => '  final answer\n');
    const result = projectMessageResult({
      ...resultInput,
      message: {
        ...completedMessage,
        settlement: {
          assistantMessageId: 'msg_answer',
          facts: { gateResult: 'pass' },
          branch: 'main',
        },
      },
      readAssistantText,
    });

    expect(readAssistantText).toHaveBeenCalledExactlyOnceWith('msg_answer');
    expect(result).toMatchObject({
      status: 'completed',
      assistant: { messageId: 'msg_answer', text: 'final answer' },
      gateResult: 'pass',
      branch: 'main',
    });
    expect(result.failure).toBeUndefined();

    readAssistantText.mockClear();
    const withoutAnswer = projectMessageResult({
      ...resultInput,
      message: completedMessage,
      readAssistantText,
    });
    expect(withoutAnswer.assistant).toBeUndefined();
    expect(readAssistantText).not.toHaveBeenCalled();
  });

  it.each([
    ['failed', 'workspace_setup_failed', false],
    ['failed', 'workspace_setup_failed', true],
    ['cancelled', 'interrupted', false],
    ['cancelled', 'interrupted', true],
  ] as const)('projects %s (%s) with settlement record: %s', (state, reason, hasSettlement) => {
    const message: SessionMessage = {
      ...completedMessage,
      state,
      reason,
      settlement: hasSettlement
        ? { facts: { workspaceSubtype: 'git_rate_limited' }, branch: 'main' }
        : undefined,
    };
    const projected = projectSettledMessageFailure(message, message.settlement?.facts ?? {});
    if (projected === undefined) throw new Error('Missing settled failure');

    const result = projectMessageResult({ ...resultInput, message });
    expect(result.status).toBe(state === 'cancelled' ? 'interrupted' : 'failed');
    expect(result.failure).toEqual({
      ...projected,
      retryable: isTerminalFailureRetryable({
        failureStage: projected.stage,
        failureCode: projected.code,
      }),
    });
    expect(result.failure?.stage).toBeTruthy();
    expect(result.failure?.code).toBeTruthy();
  });

  it('keeps the legacy public subtype and the specific sentence for a commit read timeout', () => {
    const message: SessionMessage = {
      ...completedMessage,
      state: 'failed',
      reason: 'workspace_setup_failed',
      settlement: { facts: { workspaceSubtype: 'commit_read_timeout' } },
    };

    const result = projectMessageResult({ ...resultInput, message });

    expect(result.status).toBe('failed');
    expect(result.failure).toMatchObject({
      stage: 'pre_dispatch',
      code: 'workspace_setup_failed',
      subtype: 'workspace_setup_unknown',
      message: 'Reading the repository commit timed out',
      retryable: true,
    });
  });

  it('keeps the pre-upgrade polling code with the compute account message', () => {
    const message: SessionMessage = {
      ...completedMessage,
      state: 'failed',
      acceptedAt: null,
      reason: 'byoc_aws_quota_exceeded',
    };

    const result = projectMessageResult({
      ...resultInput,
      message,
      computeAccountLimitCode: true,
    });

    expect(result.failure).toMatchObject({
      stage: 'pre_dispatch',
      code: 'container_limit_reached',
      message:
        'The compute account reached its quota limit. Free unused resources or request a quota increase in the compute account, then try again.',
      retryable: false,
    });

    const frozenLegacyOutputSchema = CloudAgentSafeFailureSchema.safeExtend({
      code: z
        .enum(CLOUD_AGENT_FAILURE_CODES)
        .refine(code => code !== 'compute_account_limit_reached'),
      retryable: z.boolean(),
    });
    expect(frozenLegacyOutputSchema.safeParse(result.failure).success).toBe(true);
  });

  it('summarizes the last failed setup step without its command or output', () => {
    const attempt: PreparationAttempt = {
      id: 'attempt_a',
      triggerMessageId: completedMessage.messageId,
      status: 'failed',
      startedAt: 1,
      revision: 3,
      steps: [
        {
          id: 'setup',
          key: 'setup_commands',
          kind: 'phase',
          label: 'Running setup commands',
          status: 'failed',
          startedAt: 1,
          revision: 3,
        },
        {
          id: 'command',
          key: 'setup_commands',
          kind: 'setup_command',
          label: setupCommandLabel('build', 1, 'exit 7'),
          status: 'failed',
          startedAt: 2,
          revision: 2,
          command: 'exit 7',
          exitCode: 7,
          outputTail: 'command output',
          latestDetail: 'command detail',
          safeError: 'workspace_setup_failed',
        },
      ],
    };
    const result = projectMessageResult({
      ...resultInput,
      message: completedMessage,
      readPreparation: () => attempt,
    });
    expect(result.preparation).toEqual({
      status: 'failed',
      failedStepLabel: 'Build command 1',
      reason: 'Workspace setup failed',
    });
    expect(
      projectMessageResult({ ...resultInput, message: completedMessage }).preparation
    ).toBeUndefined();
  });
});
