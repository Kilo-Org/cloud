import { RUNTIME_HARNESSES, runtimeHarnessSchema } from '@kilocode/session-ingest-contracts';
import { describe, expect, it } from 'vitest';
import {
  CloudAgentFailedRunDiagnosticSchema,
  CloudAgentQueueReportSchema,
  CloudAgentRunContainerSchema,
  CloudAgentRunFailureClassifications,
  CloudAgentRunStatuses,
} from './cloud-agent-queue-report.js';

describe('CloudAgentFailedRunDiagnosticSchema', () => {
  it('accepts the 4096-character message cap and rejects oversized or unknown content', () => {
    const errorExpiresAt = '2026-06-25T08:04:00.000Z';
    expect(
      CloudAgentFailedRunDiagnosticSchema.safeParse({
        errorMessageRedacted: 'm'.repeat(4096),
        errorExpiresAt,
      }).success
    ).toBe(true);
    expect(
      CloudAgentFailedRunDiagnosticSchema.safeParse({
        errorMessageRedacted: 'm'.repeat(4097),
        errorExpiresAt,
      }).success
    ).toBe(false);
    expect(
      CloudAgentFailedRunDiagnosticSchema.safeParse({
        errorMessageRedacted: 'The agent failed',
        errorExpiresAt,
        responseBody: 'private fixture output',
      }).success
    ).toBe(false);
  });
});

const occurredAt = '2026-05-26T08:00:00.000Z';
const terminalAt = '2026-05-26T08:04:00.000Z';
const session = { cloudAgentSessionId: 'agent_reporting_session' };

function reportWithRun(run: Record<string, unknown>) {
  return {
    version: 1,
    type: 'run.state',
    occurredAt,
    session,
    run: { messageId: 'msg_reporting_run', queuedAt: '2026-05-26T08:01:00.000Z', ...run },
  };
}

describe('CloudAgentQueueReportSchema', () => {
  it.each(['cloudflare', 'vercel', 'cloudflare-containers'])(
    'accepts bounded runtime metadata for %s containers',
    provider => {
      const container = {
        provider,
        sandboxId: 'ses-sandbox',
        allocationId: 'allocation-1',
        instanceId: 'instance-1',
        instanceType: 'large',
        region: 'iad1',
        imageRef: 'registry.example.com/cloud-agent@sha256:abcdef',
        snapshotId: 'snapshot-1',
        runtimeBuildId: 'build-1',
        startSource: 'snapshot',
      };
      const report = CloudAgentQueueReportSchema.parse(
        reportWithRun({ status: 'completed', terminalAt, container })
      );
      expect(report.run.container).toEqual(container);
    }
  );

  it.each([
    { provider: 'unknown', sandboxId: 'sandbox' },
    { provider: 'vercel' },
    { provider: 'vercel', sandboxId: '' },
    { provider: 'vercel', sandboxId: 'sandbox', instanceId: 'x'.repeat(129) },
    { provider: 'vercel', sandboxId: 'sandbox', imageRef: 'x'.repeat(1025) },
    { provider: 'vercel', sandboxId: 'sandbox', startSource: 'unknown' },
    { provider: 'vercel', sandboxId: 'sandbox', accessToken: 'private-fixture' },
    { provider: 'vercel', sandboxId: 'sandbox', env: { SECRET: 'private-fixture' } },
  ])('rejects invalid or unapproved container metadata: %j', container => {
    expect(
      CloudAgentQueueReportSchema.safeParse(
        reportWithRun({ status: 'completed', terminalAt, container })
      ).success
    ).toBe(false);
  });

  it('accepts reports without container metadata', () => {
    const report = CloudAgentQueueReportSchema.parse(
      reportWithRun({ status: 'completed', terminalAt })
    );
    expect(report.run.container).toBeUndefined();
  });

  it('accepts observed milestone and reduced diagnostic fields on failed runs', () => {
    expect(
      CloudAgentQueueReportSchema.safeParse(
        reportWithRun({
          status: 'failed',
          wrapperRunId: 'wr_018f1e2d3c4bReportRunAbCdEF',
          dispatchAcceptedAt: '2026-05-26T08:02:00.000Z',
          agentActivityObservedAt: '2026-05-26T08:03:00.000Z',
          terminalAt,
          failureStage: 'agent_activity',
          failureCode: 'assistant_error',
          failureResponsibility: 'unknown',
          failureReason: 'assistant_unknown',
          diagnostic: {
            errorMessageRedacted: 'Wrapper stopped unexpectedly',
            errorExpiresAt: '2026-06-25T08:04:00.000Z',
          },
        })
      ).success
    ).toBe(true);
  });

  it('rejects unknown diagnostic content at the strict producer boundary', () => {
    expect(
      CloudAgentQueueReportSchema.safeParse(
        reportWithRun({
          status: 'failed',
          terminalAt,
          failureStage: 'unknown',
          failureCode: 'unclassified',
          diagnostic: {
            errorMessageRedacted: 'The agent failed',
            errorExpiresAt: '2026-06-25T08:04:00.000Z',
            responseBody: 'private fixture output',
          },
        })
      ).success
    ).toBe(false);
  });

  it('supports retained statuses and typed failure classifications', () => {
    const reportsByStatus = {
      queued: reportWithRun({ status: 'queued' }),
      accepted: reportWithRun({
        status: 'accepted',
        dispatchAcceptedAt: '2026-05-26T08:02:00.000Z',
      }),
      completed: reportWithRun({ status: 'completed', terminalAt }),
      failed: reportWithRun({
        status: 'failed',
        terminalAt,
        failureStage: 'unknown',
        failureCode: 'unclassified',
      }),
      interrupted: reportWithRun({
        status: 'interrupted',
        terminalAt,
        failureStage: 'interruption',
        failureCode: 'user_interrupt',
      }),
    };
    for (const status of CloudAgentRunStatuses) {
      expect(CloudAgentQueueReportSchema.safeParse(reportsByStatus[status]).success).toBe(true);
    }
    for (const classification of CloudAgentRunFailureClassifications) {
      expect(
        CloudAgentQueueReportSchema.safeParse(
          reportWithRun({
            status: classification.failureStage === 'interruption' ? 'interrupted' : 'failed',
            terminalAt,
            ...classification,
          })
        ).success
      ).toBe(true);
    }
  });

  it.each(['wrapper_ping_timeout', 'wrapper_no_output', 'wrapper_disconnected'] as const)(
    'accepts %s before and after observed agent activity',
    failureCode => {
      for (const failureStage of ['post_dispatch_no_activity', 'agent_activity'] as const) {
        const report = CloudAgentQueueReportSchema.parse(
          reportWithRun({
            status: 'failed',
            dispatchAcceptedAt: '2026-05-26T08:02:00.000Z',
            ...(failureStage === 'agent_activity'
              ? { agentActivityObservedAt: '2026-05-26T08:03:00.000Z' }
              : {}),
            terminalAt,
            failureStage,
            failureCode,
          })
        );

        expect(report.run).toMatchObject({ failureStage, failureCode });
      }
    }
  );

  it('accepts the compute account limit before dispatch with user responsibility', () => {
    const report = CloudAgentQueueReportSchema.parse(
      reportWithRun({
        status: 'failed',
        terminalAt,
        failureStage: 'pre_dispatch',
        failureCode: 'compute_account_limit_reached',
        failureResponsibility: 'user',
        failureReason: 'compute_account_limit_reached',
      })
    );

    expect(report.run).toMatchObject({
      status: 'failed',
      failureStage: 'pre_dispatch',
      failureCode: 'compute_account_limit_reached',
      failureResponsibility: 'user',
      failureReason: 'compute_account_limit_reached',
    });
  });

  it('accepts payment_required before dispatch without acceptance or activity timestamps', () => {
    const report = CloudAgentQueueReportSchema.parse(
      reportWithRun({
        status: 'failed',
        terminalAt,
        failureStage: 'pre_dispatch',
        failureCode: 'payment_required',
      })
    );

    expect(report.run).toMatchObject({
      failureStage: 'pre_dispatch',
      failureCode: 'payment_required',
    });
    expect(report.run).not.toHaveProperty('dispatchAcceptedAt');
    expect(report.run).not.toHaveProperty('agentActivityObservedAt');
  });

  it('rejects removed lifecycle fields and unsafe transport content', () => {
    const removedOrUnsafeFields = [
      ['isInitialMessage', true],
      ['mode', 'code'],
      ['model', 'model/private'],
      ['dispatchAcceptanceKind', 'observed'],
      ['completionSource', 'wrapper_failure'],
      ['deliveryAttempts', 1],
      ['callbackRequired', true],
      ['prompt', 'summarize private code'],
      ['repository', 'private/repository'],
      ['stderr', 'private output'],
    ] as const;
    for (const [key, value] of removedOrUnsafeFields) {
      expect(
        CloudAgentQueueReportSchema.safeParse(reportWithRun({ status: 'queued', [key]: value }))
          .success
      ).toBe(false);
    }
    expect(
      CloudAgentQueueReportSchema.safeParse({
        version: 1,
        type: 'session.runtime',
        occurredAt,
        session: { cloudAgentSessionId: 'agent_reporting_session' },
      }).success
    ).toBe(false);
  });

  it('requires coherent terminal, dispatch, failure, and diagnostic facts', () => {
    const diagnostic = {
      errorMessageRedacted: 'm'.repeat(4096),
      errorExpiresAt: '2026-06-25T08:04:00.000Z',
    };
    expect(
      CloudAgentQueueReportSchema.safeParse(
        reportWithRun({
          status: 'failed',
          terminalAt,
          failureStage: 'pre_dispatch',
          failureCode: 'workspace_setup_failed',
          diagnostic,
        })
      ).success
    ).toBe(true);
    expect(
      CloudAgentQueueReportSchema.safeParse(reportWithRun({ status: 'accepted' })).success
    ).toBe(false);
    expect(
      CloudAgentQueueReportSchema.safeParse(
        reportWithRun({ status: 'queued', dispatchAcceptedAt: occurredAt })
      ).success
    ).toBe(false);
    expect(
      CloudAgentQueueReportSchema.safeParse(
        reportWithRun({
          status: 'failed',
          terminalAt,
          failureStage: 'pre_dispatch',
          failureCode: 'workspace_setup_failed',
          diagnostic: { ...diagnostic, errorMessageRedacted: 'm'.repeat(4097) },
        })
      ).success
    ).toBe(false);
    expect(
      CloudAgentQueueReportSchema.safeParse(
        reportWithRun({ status: 'completed', terminalAt, diagnostic })
      ).success
    ).toBe(false);
  });

  it('accepts additive responsibility facts only as a complete failed-run pair', () => {
    const failed = {
      status: 'failed',
      terminalAt,
      failureStage: 'pre_dispatch',
      failureCode: 'workspace_setup_failed',
      workspaceFailureSubtype: 'setup_command_failed',
      failureResponsibility: 'user',
      failureReason: 'setup_command',
    };
    expect(CloudAgentQueueReportSchema.safeParse(reportWithRun(failed)).success).toBe(true);
    expect(
      CloudAgentQueueReportSchema.safeParse(reportWithRun({ ...failed, failureReason: undefined }))
        .success
    ).toBe(false);
    expect(
      CloudAgentQueueReportSchema.safeParse(
        reportWithRun({
          status: 'completed',
          terminalAt,
          failureResponsibility: 'platform',
          failureReason: 'delivery',
        })
      ).success
    ).toBe(false);
  });

  it('accepts a provider responsibility pair on a failed run and keeps the existing refines', () => {
    const providerFailed = {
      status: 'failed',
      terminalAt,
      failureStage: 'agent_activity',
      failureCode: 'assistant_error',
      failureResponsibility: 'provider',
      failureReason: 'provider_unavailable',
    };
    const parsed = CloudAgentQueueReportSchema.safeParse(reportWithRun(providerFailed));
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.run).toMatchObject({
      failureResponsibility: 'provider',
      failureReason: 'provider_unavailable',
    });
    expect(
      CloudAgentQueueReportSchema.safeParse(
        reportWithRun({ ...providerFailed, failureReason: undefined })
      ).success
    ).toBe(false);
    const interruptedProvider = CloudAgentQueueReportSchema.safeParse(
      reportWithRun({
        status: 'interrupted',
        terminalAt,
        failureStage: 'interruption',
        failureCode: 'user_interrupt',
        failureResponsibility: 'provider',
        failureReason: 'provider_unavailable',
      })
    );
    expect(interruptedProvider.success).toBe(false);
    expect(!interruptedProvider.success && interruptedProvider.error.issues).toContainEqual(
      expect.objectContaining({
        path: ['run', 'failureResponsibility'],
        message: 'Failure responsibility is permitted only on failed runs',
      })
    );
    expect(
      CloudAgentQueueReportSchema.safeParse(
        reportWithRun({ ...providerFailed, failureResponsibility: 'provider_retired' })
      ).success
    ).toBe(false);
  });

  it('requires strict ISO timestamps at the queue boundary', () => {
    expect(
      CloudAgentQueueReportSchema.safeParse(
        reportWithRun({ status: 'completed', terminalAt: '2026/05/26 08:04:00' })
      ).success
    ).toBe(false);
  });

  it('round-trips a complete reporting anchor for a session without an initial turn', () => {
    const parsed = CloudAgentQueueReportSchema.parse({
      ...reportWithRun({ status: 'queued', queuedAt: '2026-05-26T08:01:00.000Z' }),
      session: {
        cloudAgentSessionId: 'agent_reporting_session',
        kiloSessionId: 'ses_12345678901234567890123456',
        initialMessageId: 'msg_anchor_first',
        reportingCreatedAt: '2026-05-26T07:59:00.000Z',
      },
    });

    expect(parsed.session).toEqual({
      cloudAgentSessionId: 'agent_reporting_session',
      kiloSessionId: 'ses_12345678901234567890123456',
      initialMessageId: 'msg_anchor_first',
      reportingCreatedAt: '2026-05-26T07:59:00.000Z',
    });
  });

  it('keeps the legacy anchor-free session shape valid', () => {
    expect(
      CloudAgentQueueReportSchema.safeParse({
        ...reportWithRun({ status: 'queued' }),
        session: { cloudAgentSessionId: 'agent_reporting_session' },
      }).success
    ).toBe(true);
  });

  it('accepts every canonical runtime harness and rejects values outside the contract', () => {
    expect(runtimeHarnessSchema.options).toEqual([...RUNTIME_HARNESSES]);
    for (const runtimeHarness of RUNTIME_HARNESSES) {
      expect(
        CloudAgentRunContainerSchema.safeParse({
          provider: 'vercel',
          sandboxId: 'sb_123',
          runtimeHarness,
        }).success
      ).toBe(true);
    }
    expect(
      CloudAgentRunContainerSchema.safeParse({
        provider: 'vercel',
        sandboxId: 'sb_123',
        runtimeHarness: 'unknown',
      }).success
    ).toBe(false);
  });

  it('rejects a partial reporting anchor', () => {
    for (const partial of [
      { kiloSessionId: 'ses_12345678901234567890123456' },
      { initialMessageId: 'msg_anchor_first' },
      { reportingCreatedAt: '2026-05-26T07:59:00.000Z' },
      {
        kiloSessionId: 'ses_12345678901234567890123456',
        initialMessageId: 'msg_anchor_first',
      },
    ]) {
      expect(
        CloudAgentQueueReportSchema.safeParse({
          ...reportWithRun({ status: 'queued' }),
          session: { cloudAgentSessionId: 'agent_reporting_session', ...partial },
        }).success
      ).toBe(false);
    }
  });
});
