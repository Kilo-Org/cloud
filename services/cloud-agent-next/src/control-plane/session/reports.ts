import {
  CloudAgentQueueReportSchema,
  DIAGNOSTIC_RETENTION_MS,
  type CloudAgentQueueReport,
  type CloudAgentRunStateReport,
} from '@kilocode/worker-utils/cloud-agent-queue-report';
import {
  type CloudAgentAssistantFailureReason,
  type CloudAgentFailureCode,
  type CloudAgentProviderOwnership,
  type WorkspaceFailureSubtype,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { logger } from '../../logger.js';
import {
  assistantFailureMessage,
  projectSafeFailure,
  workspaceFailureMessage,
  type SafeFailureProjection,
} from '../../session/safe-failure-projection.js';
import {
  catalogLoadMessage,
  resolveAssistantProviderOwnership,
} from '../../shared/assistant-failure.js';
import {
  failedRunDiagnosticMessage,
  buildRunStateReport,
  type RunReportAnchor,
} from '../../telemetry/queue-reports.js';
import {
  classifyControlPlaneRunFailure,
  type ControlPlaneFailureClassification,
  type ControlPlaneFailureClassificationOptions,
  type ControlPlaneRunFailure,
} from '../../telemetry/control-plane-failure.js';
import type { ReportAnchor } from '../../sandbox-session/report-outbox.js';
import { errorLogFields } from '../sandbox/error-log-fields.js';
import { messageFailureText, storedDiagnosticText } from './failure-messages.js';
import type { SessionMessage } from './messages.js';

/**
 * Bounded facts supplied by the settling caller and retained in the message's
 * settlement record for polling (spec §5).
 */
export type ControlPlaneReportFacts = {
  assistantReason?: CloudAgentAssistantFailureReason;
  providerOwnership?: CloudAgentProviderOwnership;
  workspaceSubtype?: WorkspaceFailureSubtype;
  gateResult?: 'pass' | 'fail';
};

/**
 * Subtypes added after the public failure contract froze. The callback and public
 * projection keep their specific message but name a legacy subtype, so an older
 * strict reader still accepts the record and its classifier keeps the right category.
 */
const PUBLIC_LEGACY_WORKSPACE_SUBTYPES: Partial<
  Record<WorkspaceFailureSubtype, WorkspaceFailureSubtype>
> = {
  commit_read_timeout: 'workspace_setup_unknown',
  git_ip_allow_list_blocked: 'git_authentication_failed',
  git_remote_server_error: 'git_network_failed',
};

/** The message state vocabulary maps onto the report `run.status` (spec §10). */
const REPORT_STATUS: Record<SessionMessage['state'], CloudAgentRunStateReport['run']['status']> = {
  queued: 'queued',
  accepted: 'accepted',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'interrupted',
};

/** The stored report outbox anchor as the queue report contract wants it. */
export function reportAnchorForQueue(anchor: ReportAnchor): RunReportAnchor {
  return {
    kiloSessionId: anchor.kiloSessionId,
    initialMessageId: anchor.initialMessageId,
    reportingCreatedAt: new Date(anchor.createdAt).toISOString(),
  };
}

/**
 * Classifies a settled message with the one control-plane mapping owner. The
 * report writer and the terminal callback both read the same classification, so
 * the failure a receiver sees cannot drift from the failure telemetry records.
 */
export function classifySettledMessageFailure(
  message: SessionMessage,
  facts: ControlPlaneReportFacts,
  options?: ControlPlaneFailureClassificationOptions
): ControlPlaneRunFailure {
  return classifyControlPlaneRunFailure({
    reason: message.reason ?? undefined,
    dispatchState: message.acceptedAt === null ? 'pre_dispatch' : 'accepted',
    status: message.state === 'cancelled' ? 'interrupted' : 'failed',
    ...(facts.assistantReason === undefined ? {} : { assistantReason: facts.assistantReason }),
    ...(facts.providerOwnership === undefined
      ? {}
      : { providerOwnership: facts.providerOwnership }),
    ...(facts.workspaceSubtype === undefined ? {} : { workspaceSubtype: facts.workspaceSubtype }),
    ...(message.intent.agent.model === undefined
      ? {}
      : { admittedModel: message.intent.agent.model }),
    ...(options?.computeAccountLimitCode === undefined
      ? {}
      : { computeAccountLimitCode: options.computeAccountLimitCode }),
  });
}

export type SettledMessageFailure = SafeFailureProjection & ControlPlaneFailureClassification;

/**
 * The structured failure a terminal callback carries. It mirrors the legacy
 * plane's `projectSafeFailure(state)` so a receiver can classify the failure
 * from structure (stage, code, workspace subtype, assistant reason) rather than
 * matching error text. Only failed or cancelled messages have a failure.
 */
export function projectSettledMessageFailure(
  message: SessionMessage,
  facts: ControlPlaneReportFacts,
  options?: ControlPlaneFailureClassificationOptions
): SettledMessageFailure | undefined {
  if (message.state !== 'failed' && message.state !== 'cancelled') return undefined;
  const classification = classifySettledMessageFailure(message, facts, options);
  // The wrapper leaves ownership unknown unless it saw a BYOK marker. The
  // callback reports an admitted model as managed so a receiver separates a
  // Kilo-side rate limit from a BYOK one; the receiver does not get the
  // admitted model and so cannot make that distinction itself.
  const providerOwnership = resolveAssistantProviderOwnership(
    facts.providerOwnership,
    facts.assistantReason,
    message.intent.agent.model
  );
  const projected = projectSafeFailure({
    failureStage: classification.stage,
    failureCode: classification.code,
    failureSubtype: facts.workspaceSubtype,
    assistantFailureReason: facts.assistantReason,
    safeFailureMessage:
      classification.code === 'assistant_error'
        ? reportedCatalogMessage(message, facts)
        : classification.code === 'admission_billing_unavailable' &&
            message.reason === 'compute_admission_unavailable'
          ? messageFailureText(message.reason)
          : undefined,
    providerOwnership,
  });
  const publicSubtype =
    projected?.subtype === undefined
      ? undefined
      : PUBLIC_LEGACY_WORKSPACE_SUBTYPES[projected.subtype];
  return {
    ...projected,
    // Callback targets and public polling are not version-locked with this
    // Worker. The projected message keeps the specific cause, but the public
    // subtype stays the legacy value an older reader already accepts, so a
    // strict pre-upgrade reader still reads the whole failure record.
    ...(publicSubtype === undefined ? {} : { subtype: publicSubtype }),
    stage: classification.stage,
    code: classification.code,
  };
}

function reportedCatalogMessage(message: SessionMessage, facts: ControlPlaneReportFacts) {
  return facts.assistantReason === 'model_catalog_unavailable'
    ? catalogLoadMessage(message.reason)
    : undefined;
}

function timestamp(value: number): string {
  return new Date(value).toISOString();
}

function diagnosticForFailure(
  message: SessionMessage,
  code: CloudAgentFailureCode,
  facts: ControlPlaneReportFacts
): CloudAgentRunStateReport['run']['diagnostic'] {
  let errorMessageRedacted = failedRunDiagnosticMessage(code);
  if (code === 'workspace_setup_failed') {
    errorMessageRedacted = facts.workspaceSubtype
      ? workspaceFailureMessage(facts.workspaceSubtype)
      : (storedDiagnosticText(message.reason) ?? 'Workspace setup failed');
  } else if (code === 'assistant_error') {
    errorMessageRedacted =
      reportedCatalogMessage(message, facts) ??
      assistantFailureMessage(facts.assistantReason ?? 'unknown');
  } else if (
    code === 'admission_billing_unavailable' &&
    message.reason === 'compute_admission_unavailable'
  ) {
    errorMessageRedacted = 'Sandbox compute admission could not be verified';
  }
  return {
    errorMessageRedacted: errorMessageRedacted ?? 'Run failed without a classified cause',
    errorExpiresAt: timestamp((message.settledAt ?? message.createdAt) + DIAGNOSTIC_RETENTION_MS),
  };
}

/**
 * Builds the one report a terminal message produces (spec §5, §10). Only a
 * terminal message has a report; a report that cannot be assembled from the
 * message facts returns `undefined` so a report failure never fails the turn.
 */
export function buildControlPlaneMessageReport(params: {
  cloudAgentSessionId: string;
  message: SessionMessage;
  anchor?: RunReportAnchor;
  facts?: ControlPlaneReportFacts;
  occurrenceAt?: number;
  computeAccountLimitCode?: boolean;
}): CloudAgentQueueReport | undefined {
  const { message } = params;
  if (message.settledAt === null) return undefined;
  const facts = params.facts ?? {};
  try {
    const run: CloudAgentRunStateReport['run'] = {
      messageId: message.messageId,
      status: REPORT_STATUS[message.state],
      queuedAt: timestamp(message.createdAt),
      ...(message.acceptedAt === null ? {} : { dispatchAcceptedAt: timestamp(message.acceptedAt) }),
      terminalAt: timestamp(message.settledAt),
      ...(message.container === undefined ? {} : { container: message.container }),
    };
    if (message.state === 'failed' || message.state === 'cancelled') {
      const classification = classifySettledMessageFailure(message, facts, {
        computeAccountLimitCode: params.computeAccountLimitCode === true,
      });
      // The report status is owned by the mapping, never re-derived here.
      run.status = classification.reportStatus;
      run.failureStage = classification.stage;
      run.failureCode = classification.code;
      if (run.status === 'failed') {
        if (classification.responsibility !== undefined) {
          run.failureResponsibility = classification.responsibility;
        }
        if (classification.failureReason !== undefined) {
          run.failureReason = classification.failureReason;
        }
        if (classification.code === 'workspace_setup_failed' && facts.workspaceSubtype) {
          run.workspaceFailureSubtype = facts.workspaceSubtype;
        }
        run.diagnostic = diagnosticForFailure(message, classification.code, facts);
      }
    }
    const report = buildRunStateReport({
      cloudAgentSessionId: params.cloudAgentSessionId,
      ...(params.anchor === undefined ? {} : { anchor: params.anchor }),
      run,
      occurredAt: params.occurrenceAt ?? Date.now(),
    });
    const parsed = CloudAgentQueueReportSchema.safeParse(report);
    if (!parsed.success) {
      logger
        .withFields({
          sessionId: params.cloudAgentSessionId,
          messageId: message.messageId,
          issuePaths: parsed.error.issues
            .map(issue => issue.path.join('.'))
            .join(',')
            .slice(0, 512),
        })
        .warn('Cloud Agent report failed schema validation and was dropped');
      return undefined;
    }
    return parsed.data;
  } catch (error) {
    logger
      .withFields({
        sessionId: params.cloudAgentSessionId,
        messageId: message.messageId,
        ...errorLogFields(error),
      })
      .warn('Cloud Agent report could not be built; the turn is unaffected');
    return undefined;
  }
}
