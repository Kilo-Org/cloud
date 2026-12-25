import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { logger } from '../../logger.js';
import type { SessionMessage } from './messages.js';
import { buildControlPlaneMessageReport, projectSettledMessageFailure } from './reports.js';
import {
  assistantFailureMessage,
  classifyAssistantFailure,
} from '../../shared/assistant-failure.js';

function message(
  overrides: Partial<SessionMessage> & Pick<SessionMessage, 'state'>
): SessionMessage {
  return {
    messageId: 'm1',
    intent: {
      messageId: 'm1',
      turn: { type: 'prompt', prompt: 'review this' },
      agent: { mode: 'code', model: 'test/model' },
    } as SessionMessage['intent'],
    createdAt: 1,
    acceptedAt: null,
    settledAt: 2,
    reason: null,
    ...overrides,
  };
}

describe('projectSettledMessageFailure', () => {
  it.each([
    ['network', 'network error'],
    ['schema', 'unreadable response'],
    ['HTTP 500', 'HTTP 500'],
    ['HTTP 404', 'HTTP 404'],
    ['http', 'HTTP error'],
  ])('preserves the catalog cause %s in the run report and callback', (detail, cause) => {
    const expected = `The Kilo model catalog could not be loaded (${cause})`;
    const classified = classifyAssistantFailure({
      type: 'provider.no-route',
      message: `Failed to load the Kilo model catalog (${detail}). Check your connection and credentials.`,
    });
    const settled = message({ state: 'failed', acceptedAt: 1, reason: classified.safeMessage });
    const facts = { assistantReason: classified.reason };

    expect(
      buildControlPlaneMessageReport({
        cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
        message: settled,
        facts,
      })?.run
    ).toMatchObject({
      status: 'failed',
      failureCode: 'assistant_error',
      failureReason: 'model_catalog_unavailable',
      failureResponsibility: 'platform',
      diagnostic: { errorMessageRedacted: expected },
    });
    expect(projectSettledMessageFailure(settled, facts)).toMatchObject({
      code: 'assistant_error',
      assistantReason: 'model_catalog_unavailable',
      message: expected,
    });
  });

  it('discards unexpected text attached to a stored catalog reason', () => {
    const settled = message({
      state: 'failed',
      acceptedAt: 1,
      reason: 'The Kilo model catalog could not be loaded (network error) extra detail',
    });
    const facts = { assistantReason: 'model_catalog_unavailable' as const };
    expect(projectSettledMessageFailure(settled, facts)?.message).toBe(
      assistantFailureMessage(facts.assistantReason)
    );
    expect(
      buildControlPlaneMessageReport({
        cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
        message: settled,
        facts,
      })?.run.diagnostic?.errorMessageRedacted
    ).toBe(assistantFailureMessage(facts.assistantReason));
  });

  it('projects a confirmed account quota through the terminal callback', () => {
    const settled = message({
      state: 'failed',
      acceptedAt: 1,
      reason: assistantFailureMessage('account_quota_exceeded'),
    });

    expect(
      projectSettledMessageFailure(settled, { assistantReason: 'account_quota_exceeded' })
    ).toMatchObject({
      stage: 'agent_activity',
      code: 'assistant_error',
      assistantReason: 'account_quota_exceeded',
    });
  });

  it.each([
    {
      reason: 'compute_admission_unavailable',
      diagnostic: 'Sandbox compute admission could not be verified',
      copy: 'Sandbox compute eligibility could not be verified. Try again shortly.',
    },
    {
      reason: 'billing_unavailable',
      diagnostic: 'Sandbox billing or capacity verification is unavailable. Try again shortly.',
      copy: 'Sandbox billing or capacity verification is unavailable. Try again shortly.',
    },
  ])(
    'preserves the $reason admission outage in reports and terminal callbacks',
    ({ reason, diagnostic, copy }) => {
      const settled = message({ state: 'failed', reason });
      const report = buildControlPlaneMessageReport({
        cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
        message: settled,
      });

      expect(report?.run).toMatchObject({
        status: 'failed',
        failureStage: 'pre_dispatch',
        failureCode: 'admission_billing_unavailable',
        failureResponsibility: 'platform',
        failureReason: 'admission_billing_unavailable',
        diagnostic: { errorMessageRedacted: diagnostic },
      });
      expect(projectSettledMessageFailure(settled, {})).toEqual({
        stage: 'pre_dispatch',
        code: 'admission_billing_unavailable',
        message: copy,
      });
    }
  );

  it.each(['completion_unconfirmed', 'no_outcome'])(
    'keeps %s classified in reports and terminal callbacks',
    reason => {
      const settled = message({ state: 'failed', acceptedAt: 1, reason });
      const report = buildControlPlaneMessageReport({
        cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
        message: settled,
      });

      expect(report?.run).toMatchObject({
        status: 'failed',
        failureStage: 'post_dispatch_no_activity',
        failureCode: 'wrapper_no_output',
        failureResponsibility: 'platform',
        failureReason: 'wrapper_liveness',
        diagnostic: {
          errorMessageRedacted: 'Wrapper made no execution progress during the watchdog window',
        },
      });
      expect(projectSettledMessageFailure(settled, {})).toMatchObject({
        stage: 'post_dispatch_no_activity',
        code: 'wrapper_no_output',
      });
    }
  );

  it.each([400, 402, 403])(
    'preserves classified BYOK APIError %s facts in the callback projection',
    statusCode => {
      const classified = classifyAssistantFailure({
        name: 'APIError',
        data: { statusCode, responseBody: '{"error_type":"byok_error","message":"poison-body"}' },
      });
      const failure = projectSettledMessageFailure(
        message({ state: 'failed', acceptedAt: 1, reason: classified.safeMessage }),
        { assistantReason: classified.reason, providerOwnership: classified.providerOwnership }
      );

      expect(failure).toMatchObject({
        stage: 'agent_activity',
        code: classified.terminalCode ?? 'assistant_error',
        assistantReason: classified.reason,
        providerOwnership: 'byok',
      });
      expect(JSON.stringify(failure)).not.toContain('poison');
    }
  );

  it('does not attribute a missing-agent configuration failure to a managed provider', () => {
    const classified = classifyAssistantFailure({
      name: 'UnknownError',
      data: {
        message: 'Agent not found: "foreman". Available agents: code, plan',
      },
    });

    const report = buildControlPlaneMessageReport({
      cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
      message: message({
        state: 'failed',
        acceptedAt: 1,
        reason: classified.safeMessage,
      }),
      facts: {
        assistantReason: classified.reason,
        providerOwnership: classified.providerOwnership,
      },
    });

    expect(report?.run).toMatchObject({
      failureStage: 'agent_activity',
      failureCode: 'assistant_error',
      failureResponsibility: 'user',
      failureReason: 'assistant_invalid_request',
    });
  });

  it('projects a workspace clone timeout subtype onto the callback failure', () => {
    const failure = projectSettledMessageFailure(
      message({ state: 'failed', reason: 'workspace_setup_failed' }),
      { workspaceSubtype: 'git_clone_timeout' }
    );

    expect(failure).toMatchObject({
      stage: 'pre_dispatch',
      code: 'workspace_setup_failed',
      subtype: 'git_clone_timeout',
      message: 'Repository clone timed out',
    });
  });

  it('projects a plain pre-dispatch failure without a subtype', () => {
    const failure = projectSettledMessageFailure(
      message({ state: 'failed', reason: 'preparation_timeout' }),
      {}
    );

    expect(failure).toMatchObject({ stage: 'pre_dispatch', code: 'wrapper_start_failed' });
    expect(failure?.subtype).toBeUndefined();
  });

  it('keeps the legacy public subtype but the specific sentence for a commit read timeout', () => {
    const failure = projectSettledMessageFailure(
      message({ state: 'failed', reason: 'workspace_setup_failed' }),
      { workspaceSubtype: 'commit_read_timeout' }
    );

    // Callback and polling receivers are not version-locked with this Worker:
    // the legacy subtype keeps an old strict reader from dropping the whole
    // record, and the message still names the exact cause.
    expect(failure).toMatchObject({
      stage: 'pre_dispatch',
      code: 'workspace_setup_failed',
      subtype: 'workspace_setup_unknown',
      message: 'Reading the repository commit timed out',
    });
  });

  it('projects an IP allow-list clone refusal to the legacy authentication subtype with the specific sentence', () => {
    const failure = projectSettledMessageFailure(
      message({ state: 'failed', reason: 'workspace_setup_failed' }),
      { workspaceSubtype: 'git_ip_allow_list_blocked' }
    );

    // Code Review maps the legacy authentication subtype to repository_auth_failed and
    // treats it as non-retryable; the message keeps the actionable copy.
    expect(failure).toMatchObject({
      stage: 'pre_dispatch',
      code: 'workspace_setup_failed',
      subtype: 'git_authentication_failed',
    });
    expect(failure?.message).toContain('IP allow list');
    expect(failure?.message).toContain('AWS compute');
  });

  it('keeps the internal report on the specific subtype and its diagnostic', () => {
    const report = buildControlPlaneMessageReport({
      cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
      message: message({ state: 'failed', reason: 'workspace_setup_failed' }),
      facts: { workspaceSubtype: 'commit_read_timeout' },
    });

    expect(report?.run).toMatchObject({
      status: 'failed',
      failureCode: 'workspace_setup_failed',
      workspaceFailureSubtype: 'commit_read_timeout',
      failureResponsibility: 'platform',
      failureReason: 'workspace_unknown',
      diagnostic: { errorMessageRedacted: 'Reading the repository commit timed out' },
    });
  });

  it('attributes an organization IP allow-list grant denial to user source control', () => {
    const report = buildControlPlaneMessageReport({
      cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
      message: message({ state: 'failed', reason: 'github_ip_allow_list' }),
    });

    expect(report?.run).toMatchObject({
      status: 'failed',
      failureStage: 'pre_dispatch',
      failureCode: 'workspace_setup_failed',
      failureResponsibility: 'user',
      failureReason: 'source_control_configuration',
      diagnostic: { errorMessageRedacted: 'Workspace setup failed' },
    });
    // The route records the denial as a reason without a subtype, so the report
    // subtype and the message facts stay as they are.
    expect(report?.run.workspaceFailureSubtype).toBeUndefined();
  });

  it('keeps an unconfirmed GitHub credential rejection unknown in the report', () => {
    const report = buildControlPlaneMessageReport({
      cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
      message: message({ state: 'failed', reason: 'github_installation_token_rejected' }),
    });

    expect(report?.run).toMatchObject({
      failureStage: 'pre_dispatch',
      failureCode: 'workspace_setup_failed',
      failureResponsibility: 'unknown',
      failureReason: 'workspace_unknown',
    });
  });

  it('attributes a GitHub repository-access denial to the user and stores its sentence', () => {
    const report = buildControlPlaneMessageReport({
      cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
      message: message({ state: 'failed', reason: 'github_repository_access_denied' }),
    });

    expect(report?.run).toMatchObject({
      status: 'failed',
      failureStage: 'pre_dispatch',
      failureCode: 'workspace_setup_failed',
      failureResponsibility: 'user',
      failureReason: 'source_control_authentication',
      diagnostic: {
        errorMessageRedacted:
          'The Kilo GitHub App cannot access this repository. Check the GitHub connection in Kilo, and check that the app can access this repository on GitHub. Then try again.',
      },
    });
    // The route records the denial as a reason without a subtype, so the public
    // subtype and the message facts stay as they are.
    expect(report?.run.workspaceFailureSubtype).toBeUndefined();
  });

  it('attributes a GitHub connection mismatch denial to the user and stores its sentence', () => {
    const report = buildControlPlaneMessageReport({
      cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
      message: message({ state: 'failed', reason: 'github_integration_mismatch' }),
    });

    expect(report?.run).toMatchObject({
      status: 'failed',
      failureStage: 'pre_dispatch',
      failureCode: 'workspace_setup_failed',
      failureResponsibility: 'user',
      failureReason: 'source_control_authentication',
      diagnostic: {
        errorMessageRedacted:
          'This session can no longer use its original GitHub connection. Check that the Kilo GitHub App can access this repository on GitHub, or start a new session if you reconnected GitHub.',
      },
    });
    expect(report?.run.workspaceFailureSubtype).toBeUndefined();
  });

  it('keeps the wrapper IP allow-list subtype path attributed to the user', () => {
    const report = buildControlPlaneMessageReport({
      cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
      message: message({ state: 'failed', reason: 'workspace_setup_failed' }),
      facts: { workspaceSubtype: 'git_ip_allow_list_blocked' },
    });

    expect(report?.run).toMatchObject({
      failureStage: 'pre_dispatch',
      failureCode: 'workspace_setup_failed',
      workspaceFailureSubtype: 'git_ip_allow_list_blocked',
      failureResponsibility: 'user',
      failureReason: 'source_control_configuration',
      diagnostic: { errorMessageRedacted: expect.stringContaining('IP allow list') },
    });
  });

  it('keeps the legacy report and callback classification for a BYOC AWS account quota before activation', () => {
    const settled = message({
      state: 'failed',
      acceptedAt: 1,
      reason: 'byoc_aws_quota_exceeded',
    });

    const report = buildControlPlaneMessageReport({
      cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
      message: settled,
    });

    expect(report?.run).toMatchObject({
      status: 'failed',
      failureStage: 'pre_dispatch',
      failureCode: 'container_limit_reached',
      failureResponsibility: 'user',
      failureReason: 'container_limit_reached',
      diagnostic: {
        errorMessageRedacted:
          'Concurrent container limit reached. Stop an existing container before starting another.',
      },
    });
    expect(projectSettledMessageFailure(settled, {})).toMatchObject({
      stage: 'pre_dispatch',
      code: 'container_limit_reached',
    });
  });

  it('reports and projects an enabled BYOC AWS account quota with compute-account guidance', () => {
    const settled = message({
      state: 'failed',
      acceptedAt: 1,
      reason: 'byoc_aws_quota_exceeded',
    });

    const report = buildControlPlaneMessageReport({
      cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
      message: settled,
      computeAccountLimitCode: true,
    });

    expect(report?.run).toMatchObject({
      status: 'failed',
      failureStage: 'pre_dispatch',
      failureCode: 'compute_account_limit_reached',
      failureResponsibility: 'user',
      failureReason: 'compute_account_limit_reached',
      diagnostic: { errorMessageRedacted: 'Compute account limit reached' },
    });

    const failure = projectSettledMessageFailure(settled, {}, { computeAccountLimitCode: true });
    expect(failure).toMatchObject({
      stage: 'pre_dispatch',
      code: 'compute_account_limit_reached',
      message:
        'The compute account reached its quota limit. Free unused resources or request a quota increase in the compute account, then try again.',
    });
    expect(failure?.message).not.toContain('container');
  });

  it('returns undefined for a non-terminal message', () => {
    expect(projectSettledMessageFailure(message({ state: 'queued' }), {})).toBeUndefined();
    expect(projectSettledMessageFailure(message({ state: 'accepted' }), {})).toBeUndefined();
  });
});

describe('interrupted report classification', () => {
  it.each([
    ['interrupted', 'user_interrupt'],
    ['queued_message_cancelled', 'user_interrupt'],
    ['sandbox_stopped', 'system_interrupt'],
    ['execution_limit', 'system_interrupt'],
  ] as const)(
    'stores the interruption code for a cancelled message with reason %s',
    (reason, code) => {
      const report = buildControlPlaneMessageReport({
        cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
        message: message({ state: 'cancelled', acceptedAt: 1, reason }),
      });

      expect(report?.run).toMatchObject({
        status: 'interrupted',
        failureStage: 'interruption',
        failureCode: code,
      });
      // Responsibility stays off an interrupted report by contract; the outcome
      // aggregate derives it from this code when it reads the run row.
      expect(report?.run.failureResponsibility).toBeUndefined();
    }
  );
});

describe('buildControlPlaneMessageReport container metadata', () => {
  it.each(['completed', 'failed', 'cancelled'] as const)(
    'retains the message runtime in a %s report',
    state => {
      const container = {
        provider: 'vercel' as const,
        sandboxId: 'sandbox-1',
        allocationId: 'allocation-1',
        instanceId: 'physical-session-1',
        snapshotId: 'snapshot-1',
        runtimeBuildId: 'build-1',
        startSource: 'snapshot' as const,
      };
      const report = buildControlPlaneMessageReport({
        cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
        message: message({ state, container, acceptedAt: 1, reason: 'connection_lost' }),
      });
      expect(report?.run.container).toEqual(container);
    }
  );

  it('keeps reports for messages persisted before runtime capture', () => {
    const report = buildControlPlaneMessageReport({
      cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
      message: message({ state: 'completed' }),
    });
    expect(report).toBeDefined();
    expect(report?.run).not.toHaveProperty('container');
  });
});

describe('buildControlPlaneMessageReport dropped report logging', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs only the error name when report construction throws', () => {
    const warn = vi.fn();
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);
    const settled = message({ state: 'completed' });
    Object.defineProperty(settled, 'createdAt', {
      get() {
        throw new TypeError('https://secret.example.com/token-1');
      },
    });

    expect(
      buildControlPlaneMessageReport({
        cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
        message: settled,
      })
    ).toBeUndefined();

    expect(withFields).toHaveBeenCalledWith({
      sessionId: 'workspace_11111111-1111-1111-1111-111111111111',
      messageId: 'm1',
      errorName: 'TypeError',
    });
    expect(warn).toHaveBeenCalledWith(
      'Cloud Agent report could not be built; the turn is unaffected'
    );
    expect(JSON.stringify(withFields.mock.calls)).not.toContain('secret.example.com');
  });

  it('logs bounded schema issue attribution and omits received values when construction throws', () => {
    const warn = vi.fn();
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);
    const schema = z.object(
      Object.fromEntries(
        Array.from({ length: 12 }, (_, index) => [
          `field${index}`,
          z.literal('https://a.example.com'),
        ])
      )
    );
    const parsed = schema.safeParse(
      Object.fromEntries(
        Array.from({ length: 12 }, (_, index) => [
          `field${index}`,
          'https://secret.example.com/token-1',
        ])
      )
    );
    if (parsed.success) throw new Error('fixture parsed');
    const settled = message({ state: 'completed' });
    Object.defineProperty(settled, 'container', {
      get() {
        throw parsed.error;
      },
    });

    expect(
      buildControlPlaneMessageReport({
        cloudAgentSessionId: 'workspace_11111111-1111-1111-1111-111111111111',
        message: settled,
      })
    ).toBeUndefined();

    expect(withFields).toHaveBeenCalledWith({
      sessionId: 'workspace_11111111-1111-1111-1111-111111111111',
      messageId: 'm1',
      errorName: 'ZodError',
      issues: Array.from({ length: 10 }, (_, index) => ({
        path: `field${index}`,
        code: 'invalid_value',
      })),
    });
    expect(warn).toHaveBeenCalledWith(
      'Cloud Agent report could not be built; the turn is unaffected'
    );
    expect(JSON.stringify(withFields.mock.calls)).not.toContain('secret.example.com');
  });
});
