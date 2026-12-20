import { z } from 'zod';
import {
  runtimeHarnessSchema,
  sessionIdSchema as kiloSessionIdSchema,
} from '@kilocode/session-ingest-contracts';
import {
  CloudAgentFailureCodeSchema,
  CloudAgentFailureReasonSchema,
  CloudAgentFailureResponsibilitySchema,
  CloudAgentFailureStageSchema,
  WorkspaceFailureSubtypeSchema,
} from './cloud-agent-failure.js';

export const CloudAgentRunStatuses = [
  'queued',
  'accepted',
  'completed',
  'failed',
  'interrupted',
] as const;

export const CloudAgentRunFailureClassifications = [
  { failureStage: 'pre_dispatch', failureCode: 'sandbox_connect_failed' },
  { failureStage: 'pre_dispatch', failureCode: 'workspace_setup_failed' },
  { failureStage: 'pre_dispatch', failureCode: 'kilo_server_failed' },
  { failureStage: 'pre_dispatch', failureCode: 'wrapper_start_failed' },
  { failureStage: 'pre_dispatch', failureCode: 'invalid_delivery_request' },
  { failureStage: 'pre_dispatch', failureCode: 'session_metadata_missing' },
  { failureStage: 'pre_dispatch', failureCode: 'model_missing' },
  { failureStage: 'pre_dispatch', failureCode: 'payment_required' },
  { failureStage: 'pre_dispatch', failureCode: 'admission_billing_unavailable' },
  { failureStage: 'pre_dispatch', failureCode: 'container_limit_reached' },
  { failureStage: 'pre_dispatch', failureCode: 'compute_account_limit_reached' },
  { failureStage: 'pre_dispatch', failureCode: 'account_blocked' },
  { failureStage: 'pre_dispatch', failureCode: 'delivery_failure_unknown' },
  { failureStage: 'post_dispatch_no_activity', failureCode: 'wrapper_disconnected' },
  { failureStage: 'post_dispatch_no_activity', failureCode: 'wrapper_no_output' },
  { failureStage: 'post_dispatch_no_activity', failureCode: 'wrapper_ping_timeout' },
  { failureStage: 'post_dispatch_no_activity', failureCode: 'wrapper_error_before_activity' },
  { failureStage: 'post_dispatch_no_activity', failureCode: 'missing_assistant_reply' },
  { failureStage: 'post_dispatch_no_activity', failureCode: 'payment_required' },
  { failureStage: 'post_dispatch_no_activity', failureCode: 'model_missing' },
  { failureStage: 'agent_activity', failureCode: 'assistant_error' },
  { failureStage: 'agent_activity', failureCode: 'payment_required' },
  { failureStage: 'agent_activity', failureCode: 'model_missing' },
  { failureStage: 'agent_activity', failureCode: 'wrapper_error_after_activity' },
  { failureStage: 'agent_activity', failureCode: 'wrapper_disconnected' },
  { failureStage: 'agent_activity', failureCode: 'wrapper_no_output' },
  { failureStage: 'agent_activity', failureCode: 'wrapper_ping_timeout' },
  { failureStage: 'interruption', failureCode: 'user_interrupt' },
  { failureStage: 'interruption', failureCode: 'container_shutdown' },
  { failureStage: 'interruption', failureCode: 'system_interrupt' },
  { failureStage: 'unknown', failureCode: 'unclassified' },
] as const;

const MAX_OPERATIONAL_IDENTIFIER_LENGTH = 128;
const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 4096;
export const DIAGNOSTIC_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const IsoTimestampSchema = z.string().datetime({ offset: true });
const OperationalIdentifierSchema = z.string().min(1).max(MAX_OPERATIONAL_IDENTIFIER_LENGTH);
export const CloudAgentRunContainerSchema = z
  .object({
    provider: z.enum(['cloudflare', 'vercel', 'cloudflare-containers', 'aws']),
    sandboxId: OperationalIdentifierSchema,
    allocationId: OperationalIdentifierSchema.optional(),
    instanceId: OperationalIdentifierSchema.optional(),
    instanceType: OperationalIdentifierSchema.optional(),
    region: OperationalIdentifierSchema.optional(),
    imageRef: z.string().min(1).max(1024).optional(),
    snapshotId: OperationalIdentifierSchema.optional(),
    runtimeBuildId: OperationalIdentifierSchema.optional(),
    startSource: z.enum(['image', 'snapshot']).optional(),
    runtimeHarness: runtimeHarnessSchema.optional(),
  })
  .strict();

export type CloudAgentRunContainer = z.infer<typeof CloudAgentRunContainerSchema>;

const WrapperRunIdentifierSchema = OperationalIdentifierSchema.regex(/^wr_[A-Za-z0-9_-]+$/);
const validFailureClassifications = new Set(
  CloudAgentRunFailureClassifications.map(
    classification => `${classification.failureStage}:${classification.failureCode}`
  )
);

const CloudAgentQueueSessionIdentitySchema = z
  .object({
    cloudAgentSessionId: OperationalIdentifierSchema,
    kiloSessionId: kiloSessionIdSchema.optional(),
    initialMessageId: OperationalIdentifierSchema.optional(),
    reportingCreatedAt: IsoTimestampSchema.optional(),
  })
  .strict()
  .superRefine((session, ctx) => {
    const present = [
      session.kiloSessionId,
      session.initialMessageId,
      session.reportingCreatedAt,
    ].filter(value => value !== undefined).length;
    if (present !== 0 && present !== 3) {
      ctx.addIssue({
        code: 'custom',
        message: 'Reporting anchor fields must be provided together',
        path: ['kiloSessionId'],
      });
    }
  });

export const CloudAgentFailedRunDiagnosticSchema = z
  .object({
    errorMessageRedacted: z.string().min(1).max(MAX_DIAGNOSTIC_MESSAGE_LENGTH),
    errorExpiresAt: IsoTimestampSchema,
  })
  .strict();

export type CloudAgentFailedRunDiagnostic = z.infer<typeof CloudAgentFailedRunDiagnosticSchema>;

const CloudAgentRunStateSchema = z
  .object({
    messageId: OperationalIdentifierSchema,
    status: z.enum(CloudAgentRunStatuses),
    wrapperRunId: WrapperRunIdentifierSchema.optional(),
    container: CloudAgentRunContainerSchema.optional(),
    queuedAt: IsoTimestampSchema.optional(),
    dispatchAcceptedAt: IsoTimestampSchema.optional(),
    agentActivityObservedAt: IsoTimestampSchema.optional(),
    terminalAt: IsoTimestampSchema.optional(),
    failureStage: CloudAgentFailureStageSchema.optional(),
    failureCode: CloudAgentFailureCodeSchema.optional(),
    workspaceFailureSubtype: WorkspaceFailureSubtypeSchema.optional(),
    failureResponsibility: CloudAgentFailureResponsibilitySchema.optional(),
    failureReason: CloudAgentFailureReasonSchema.optional(),
    diagnostic: CloudAgentFailedRunDiagnosticSchema.optional(),
  })
  .strict()
  .superRefine((run, ctx) => {
    const isTerminal =
      run.status === 'completed' || run.status === 'failed' || run.status === 'interrupted';
    if (isTerminal !== (run.terminalAt !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'terminalAt is required only for a terminal run state',
        path: ['terminalAt'],
      });
    }

    if ((run.failureStage === undefined) !== (run.failureCode === undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'failureStage and failureCode must be reported together',
        path: ['failureCode'],
      });
    }

    if ((run.failureResponsibility === undefined) !== (run.failureReason === undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'failureResponsibility and failureReason must be reported together',
        path: ['failureReason'],
      });
    }

    if (run.workspaceFailureSubtype !== undefined && run.failureCode !== 'workspace_setup_failed') {
      ctx.addIssue({
        code: 'custom',
        message: 'Workspace failure subtype requires workspace_setup_failed failure code',
        path: ['workspaceFailureSubtype'],
      });
    }

    if (run.failureStage !== undefined && run.failureCode !== undefined) {
      const classificationKey = `${run.failureStage}:${run.failureCode}`;
      if (!validFailureClassifications.has(classificationKey)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Failure stage and code are not a supported classification',
          path: ['failureCode'],
        });
      }
    }

    if (run.status === 'queued' && run.dispatchAcceptedAt !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'A queued run cannot contain an observed dispatch acceptance fact',
        path: ['dispatchAcceptedAt'],
      });
    }

    if (run.status === 'accepted' && run.dispatchAcceptedAt === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'An accepted run must contain an observed dispatch acceptance fact',
        path: ['dispatchAcceptedAt'],
      });
    }

    if (!isTerminal && run.failureStage !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Active runs cannot contain terminal failure facts',
        path: ['failureStage'],
      });
    }

    if (run.status === 'completed' && run.failureStage !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'A completed run cannot contain failure facts',
        path: ['failureStage'],
      });
    }

    if (run.status !== 'failed' && run.failureResponsibility !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Failure responsibility is permitted only on failed runs',
        path: ['failureResponsibility'],
      });
    }

    if (run.status === 'failed' && run.failureStage === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'A failed run must contain typed failure facts',
        path: ['failureStage'],
      });
    }

    if (run.status === 'failed' && run.failureStage === 'interruption') {
      ctx.addIssue({
        code: 'custom',
        message: 'Interruption classifications apply only to interrupted runs',
        path: ['failureStage'],
      });
    }

    if (run.status === 'interrupted' && run.failureStage !== undefined) {
      if (run.failureStage !== 'interruption') {
        ctx.addIssue({
          code: 'custom',
          message: 'Interrupted runs may contain only interruption classifications',
          path: ['failureStage'],
        });
      }
    }

    if (run.diagnostic !== undefined) {
      if (run.status !== 'failed' || run.terminalAt === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'Diagnostics are permitted only on failed terminal runs',
          path: ['diagnostic'],
        });
        return;
      }
      const terminalTimestamp = Date.parse(run.terminalAt);
      const expiryTimestamp = Date.parse(run.diagnostic.errorExpiresAt);
      if (
        expiryTimestamp <= terminalTimestamp ||
        expiryTimestamp - terminalTimestamp > DIAGNOSTIC_RETENTION_MS
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Diagnostic expiry must be after terminalAt and within 30 days',
          path: ['diagnostic', 'errorExpiresAt'],
        });
      }
    }
  });

export const CloudAgentQueueReportSchema = z
  .object({
    version: z.literal(1),
    type: z.literal('run.state'),
    occurredAt: IsoTimestampSchema,
    session: CloudAgentQueueSessionIdentitySchema,
    run: CloudAgentRunStateSchema,
  })
  .strict();

export type CloudAgentQueueReport = z.infer<typeof CloudAgentQueueReportSchema>;
export type CloudAgentRunStateReport = CloudAgentQueueReport;
