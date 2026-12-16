/**
 * Event normalizer — the single validation boundary between untyped WebSocket
 * wire data and typed internal code. Validates shape via Zod schemas then uses
 * boundary `as` casts so downstream code receives properly typed NormalizedEvents.
 */
import { z } from 'zod';
import type { AgentBoardState } from './agent-board';
import type { BackgroundActivityState } from './background-activity';
import type { SessionSnapshotFailure } from './snapshot-page';
import type { Part, QuestionInfo, Message } from '@kilocode/app-shared/opencode';
import type {
  SessionInfo,
  CloudStatus,
  SuggestionAction,
  SlashCommandInfo,
  SlashCommandCatalogStatus,
  PreparationStepSnapshot,
} from './types';
import {
  cloudWorktreeChangesReadyDataSchema,
  cloudWorkspaceArtifactsChangedDataSchema,
  isValidCloudAgentEvent,
  projectSessionGoal,
  kilocodePayloadSchema,
  messageUpdatedDataSchema,
  normalizeAssistantMessageError,
  messagePartUpdatedDataSchema,
  messagePartDeltaDataSchema,
  messagePartRemovedDataSchema,
  messageRemovedDataSchema,
  sessionStatusDataSchema,
  sessionCreatedDataSchema,
  sessionUpdatedDataSchema,
  sessionErrorDataSchema,
  sessionIdleDataSchema,
  sessionTurnCloseDataSchema,
  sessionQueueChangedDataSchema,
  questionAskedDataSchema,
  questionAskedIdentitySchema,
  questionRepliedDataSchema,
  questionRejectedDataSchema,
  permissionAskedDataSchema,
  permissionAskedIdentitySchema,
  permissionRepliedDataSchema,
  suggestionShownDataSchema,
  suggestionAcceptedDataSchema,
  suggestionDismissedDataSchema,
  completeDataSchema,
  errorDataSchema,
  preparingDataSchema,
  autocommitStartedDataSchema,
  autocommitCompletedDataSchema,
  cloudStatusDataSchema,
  cloudHostedStatusDataSchema,
  connectedDataSchema,
  commandsAvailableDataSchema,
  cloudMessageQueuedDataSchema,
  cloudMessageSentDataSchema,
  cloudMessageCompletedDataSchema,
  cloudMessageFailedDataSchema,
  type CloudAgentEvent,
  type SessionStatus,
  type CustomerBillingFailure,
} from './schemas';

/** Chat events — data mutations for messages and parts. */
export type ChatEventVersion = {
  sourceId: string;
  eventId?: number;
  cursor: number;
};

export type ChatEvent = (
  | { type: 'message.updated'; info: Message }
  | {
      type: 'message.part.updated';
      part: Part;
      time?: number | undefined;
      textOmitted?: boolean;
    }
  | {
      type: 'message.part.delta';
      sessionId: string;
      messageId: string;
      partId: string;
      field: string;
      delta: string;
    }
  | {
      type: 'message.part.removed';
      sessionId: string;
      messageId: string;
      partId: string;
    }
  | {
      type: 'message.removed';
      sessionId: string;
      messageId: string;
    }
) & { version?: ChatEventVersion };

/** Service events — lifecycle, status, questions, autocommit, preparation. */
export type ServiceEvent =
  | { type: 'background.activity'; state: BackgroundActivityState }
  | { type: 'background.invalidated' }
  | { type: 'agent-board.state'; state: AgentBoardState }
  | { type: 'agent-board.invalidated' }
  | { type: 'session.status'; sessionId: string; status: SessionStatus }
  | { type: 'session.created'; info: SessionInfo }
  | { type: 'session.updated'; info: SessionInfo }
  | { type: 'session.error'; error: string; sessionId?: string | undefined }
  | { type: 'session.idle'; sessionId: string }
  | { type: 'session.turn.close'; sessionId?: string | undefined; reason?: string | undefined }
  | {
      type: 'question.asked';
      requestId: string;
      questions?: QuestionInfo[] | undefined;
    }
  | {
      /**
       * A question request is waiting that this app cannot read: its list did
       * not parse, or it carried no questions at all, so no answer card can be
       * offered for it. The request is still pending for the CLI, so the user
       * is told it exists rather than seeing it vanish.
       */
      type: 'question.unreadable';
      requestId: string;
    }
  | { type: 'question.replied'; requestId: string }
  | { type: 'question.rejected'; requestId: string }
  | {
      type: 'permission.asked';
      requestId: string;
      permission: string;
      patterns: string[];
      metadata: Record<string, unknown>;
      always: string[];
    }
  | {
      /**
       * A permission request is waiting that this app cannot read: its scope
       * did not parse, so no consent card can be offered for it. The request is
       * still pending for the CLI, so the user is told it exists rather than
       * seeing it vanish.
       */
      type: 'permission.unreadable';
      requestId: string;
    }
  | { type: 'permission.replied'; requestId: string }
  | {
      type: 'suggestion.shown';
      requestId: string;
      text: string;
      actions: SuggestionAction[];
      /** Tool call ID that emitted this suggestion, when available. */
      callId?: string | undefined;
    }
  | {
      type: 'suggestion.accepted';
      requestId: string;
      index: number;
      action?: SuggestionAction | undefined;
    }
  | { type: 'suggestion.dismissed'; requestId: string }
  | {
      type: 'stopped';
      reason: 'complete' | 'interrupted' | 'disconnected' | 'transport-disconnected' | 'error';
      /** The transport spent its reconnect budget; only `transport-disconnected` sets it. */
      exhausted?: boolean | undefined;
      branch?: string | undefined;
      /**
       * The typed transcript-read failure this stop ends, when the transport
       * reports one. `service-state` forwards it to the same `onError` channel
       * the read used, so the terminal-vs-retryable decision keeps the machine
       * kind instead of degrading to the generic stop message.
       */
      failure?: SessionSnapshotFailure | undefined;
    }
  | { type: 'warning' }
  | {
      type: 'preparing';
      step: string;
      message: string;
      branch?: string | undefined;
      version?: 2 | undefined;
      attemptId?: string | undefined;
      triggerMessageId?: string | undefined;
      revision?: number | undefined;
      timestamp?: number | undefined;
      action?: string | undefined;
      stepId?: string | undefined;
      parentStepId?: string | undefined;
      kind?: 'phase' | 'setup_command' | undefined;
      label?: string | undefined;
      command?: string | undefined;
      commandIndex?: number | undefined;
      commandCount?: number | undefined;
      detail?: string | undefined;
      snapshotCapturedAt?: number | undefined;
      output?: string | undefined;
      safeError?: string | undefined;
      exitCode?: number | undefined;
      attempt?:
        | {
            id: string;
            triggerMessageId: string;
            status: 'running' | 'completed' | 'failed';
            startedAt: number;
            completedAt?: number | undefined;
            safeError?: string | undefined;
            revision: number;
          }
        | undefined;
      stepSnapshot?: PreparationStepSnapshot | undefined;
    }
  | { type: 'autocommit_started'; messageId: string; message?: string | undefined }
  | {
      type: 'autocommit_completed';
      repository?: string | undefined;
      messageId: string;
      success: boolean;
      message?: string | undefined;
      skipped?: boolean | undefined;
      commitHash?: string | undefined;
      commitMessage?: string | undefined;
      userMessageId?: string | undefined;
      committedAt?: string | undefined;
      pushStatus?: 'pushed' | 'failed' | 'not_attempted' | 'unknown' | undefined;
      commitMessageTruncated?: boolean | undefined;
      timestamp?: string | undefined;
    }
  | { type: 'cloud.status'; cloudStatus: CloudStatus | null }
  | { type: 'cloud.hosted.status'; cloudSessionId: string; hostedStorageLimit: boolean }
  | { type: 'bootstrap.complete' }
  | {
      type: 'connected';
      bootstrapPending?: boolean | undefined;
      ancillaryOmittedItemCount?: number | undefined;
      cloudSessionId?: string;
      sessionStatus?: SessionStatus | undefined;
      cloudStatus?: CloudStatus | undefined;
      activeMessageId?: string | null | undefined;
    }
  | {
      type: 'commands.available';
      commands: SlashCommandInfo[];
      catalogStatus?: SlashCommandCatalogStatus | undefined;
    }
  | { type: 'worktree.changes.ready'; cloudSessionId: string; revision: number }
  | { type: 'workspace.artifacts.changed'; cloudSessionId: string; revision: number }
  | { type: 'workspace.preparation.settled'; cloudSessionId: string }
  | {
      type: 'cloud.message.queued';
      messageId: string;
      executionId?: string | undefined;
      content?: string | undefined;
      createdAt?: number | undefined;
    }
  | {
      type: 'cloud.message.canceled';
      messageId: string;
      executionId?: string | undefined;
    }
  | {
      type: 'cloud.message.sent';
      messageId: string;
      executionId?: string | undefined;
      turnType?: 'command' | undefined;
    }
  | {
      type: 'cloud.message.completed';
      messageId: string;
      executionId?: string | undefined;
    }
  | {
      type: 'cloud.message.failed';
      messageId: string;
      executionId?: string | undefined;
      delivery?: 'queued' | 'sent' | undefined;
      accepted?: boolean | undefined;
      billingFailure?: CustomerBillingFailure;
      error: string;
      reason: 'interrupted' | 'exhausted' | 'execution';
      attempts?: number | undefined;
    }
  | {
      type: 'queue.changed';
      sessionId: string;
      queued: string[];
    };

export type NormalizedEvent = ChatEvent | ServiceEvent;

/**
 * Every `ChatEvent` variant, declared once. `satisfies` makes a renamed, added or
 * typo'd variant a compile error here, so this table cannot drift from the union
 * that `isChatEvent` narrows to.
 */
const CHAT_EVENT_TYPES = {
  'message.updated': true,
  'message.part.updated': true,
  'message.part.delta': true,
  'message.part.removed': true,
  'message.removed': true,
} as const satisfies Record<ChatEvent['type'], true>;

export function isChatEvent(event: NormalizedEvent): event is ChatEvent {
  return Object.hasOwn(CHAT_EVENT_TYPES, event.type);
}

/** Best-effort error message extraction from a loosely-typed error field. */
function extractErrorMessage(rawError: unknown): string {
  if (typeof rawError === 'string') return rawError;
  if (typeof rawError !== 'object' || rawError === null) return 'Unknown error';
  if (
    'data' in rawError &&
    typeof rawError.data === 'object' &&
    rawError.data !== null &&
    'message' in rawError.data &&
    typeof rawError.data.message === 'string'
  ) {
    return rawError.data.message;
  }
  if ('message' in rawError && typeof rawError.message === 'string') return rawError.message;
  return 'Unknown error';
}

const sessionModelSchema = z.object({
  providerID: z.string(),
  id: z.string(),
  variant: z.string().optional(),
});

const sessionOwnershipSchema = z.object({
  type: z.literal('flow-run'),
  sourceSessionID: z.string().startsWith('ses_'),
});

export { projectSessionGoal } from './schemas';

const connectedServiceDataSchema = connectedDataSchema.extend({
  activeMessageId: z.string().nullable().optional().catch(undefined),
});

// `cloud.message.canceled` mirrors the queued payload minus its `content` and `delivery` fields.
const cloudMessageCanceledDataSchema = z
  .object({
    messageId: z.string(),
    executionId: z.string().optional(),
  })
  .passthrough();

function normalizeSessionInfo(rawInfo: { id: string; [key: string]: unknown }): SessionInfo {
  const model = sessionModelSchema.safeParse(rawInfo['model']);
  const rawOwnership = rawInfo['ownership'];
  const ownership = sessionOwnershipSchema.safeParse(rawOwnership);
  const goal = projectSessionGoal(rawInfo['metadata']);
  return {
    id: rawInfo.id,
    parentID: rawInfo['parentID'] != null ? String(rawInfo['parentID']) : undefined,
    ...(rawOwnership === undefined ? {} : { ownership: ownership.success ? ownership.data : null }),
    ...(typeof rawInfo['title'] === 'string' ? { title: rawInfo['title'] } : {}),
    ...(model.success ? { model: model.data } : {}),
    ...(goal === undefined ? {} : { goal }),
  };
}

function normalizeInnerEvent(eventType: string, data: unknown): NormalizedEvent | null {
  switch (eventType) {
    case 'message.updated': {
      const r = messageUpdatedDataSchema.safeParse(data);
      if (!r.success) return null;
      const info = messageUpdatedDataSchema.shape.info.parse(
        normalizeAssistantMessageError(r.data.info)
      );
      return { type: 'message.updated', info: info as Message };
    }

    case 'message.part.updated': {
      const r = messagePartUpdatedDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'message.part.updated',
        part: r.data.part as Part,
        ...(r.data.time === undefined ? {} : { time: r.data.time }),
      };
    }

    case 'message.part.delta': {
      const r = messagePartDeltaDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'message.part.delta',
        sessionId: r.data.sessionID,
        messageId: r.data.messageID,
        partId: r.data.partID,
        field: r.data.field,
        delta: r.data.delta,
      };
    }

    case 'message.part.removed': {
      const r = messagePartRemovedDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'message.part.removed',
        sessionId: r.data.sessionID,
        messageId: r.data.messageID,
        partId: r.data.partID,
      };
    }

    case 'message.removed': {
      const r = messageRemovedDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'message.removed',
        sessionId: r.data.sessionID,
        messageId: r.data.messageID,
      };
    }

    case 'session.status': {
      const r = sessionStatusDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'session.status',
        sessionId: r.data.sessionID,
        status: r.data.status,
      };
    }

    case 'session.created': {
      const r = sessionCreatedDataSchema.safeParse(data);
      if (!r.success) return null;
      const rawCreated = r.data.info;
      return {
        type: 'session.created',
        info: normalizeSessionInfo(rawCreated),
      };
    }

    case 'session.updated': {
      const r = sessionUpdatedDataSchema.safeParse(data);
      if (!r.success) return null;
      const rawUpdated = r.data.info;
      return {
        type: 'session.updated',
        info: normalizeSessionInfo(rawUpdated),
      };
    }

    case 'session.error': {
      const r = sessionErrorDataSchema.safeParse(data);
      const d = r.success ? r.data : { error: undefined, sessionID: undefined };
      const sessionId = typeof d.sessionID === 'string' ? d.sessionID : undefined;
      return { type: 'session.error', error: extractErrorMessage(d.error), sessionId };
    }

    case 'session.idle': {
      const r = sessionIdleDataSchema.safeParse(data);
      if (!r.success || r.data.sessionID === undefined) return null;
      return { type: 'session.idle', sessionId: String(r.data.sessionID) };
    }

    case 'session.turn.close': {
      const r = sessionTurnCloseDataSchema.safeParse(data);
      if (!r.success) return null;
      return { type: 'session.turn.close', sessionId: r.data.sessionID, reason: r.data.reason };
    }

    case 'session.queue.changed': {
      const r = sessionQueueChangedDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'queue.changed',
        sessionId: r.data.sessionID,
        queued: r.data.queued,
      };
    }

    case 'question.asked': {
      // A request with no readable id has nothing to key a card or a notice
      // to, and no reply that could clear it, so it is dropped.
      const identity = questionAskedIdentitySchema.safeParse(data);
      if (!identity.success) return null;
      const r = questionAskedDataSchema.safeParse(data);
      // An answer card needs a non-empty list: an absent, empty or unreadable
      // one would render nothing the user could answer.
      if (r.success && r.data.questions !== undefined && r.data.questions.length > 0) {
        return {
          type: 'question.asked',
          requestId: r.data.id,
          questions: r.data.questions,
        };
      }
      // A request whose list cannot be read cannot be offered as a card, and a
      // request with no questions has nothing to ask. Neither is dropped,
      // because the CLI keeps waiting for an answer the app would otherwise
      // never mention.
      return { type: 'question.unreadable', requestId: identity.data.id };
    }

    case 'question.replied': {
      const r = questionRepliedDataSchema.safeParse(data);
      if (!r.success) return null;
      return { type: 'question.replied', requestId: r.data.requestID };
    }

    case 'question.rejected': {
      const r = questionRejectedDataSchema.safeParse(data);
      if (!r.success) return null;
      return { type: 'question.rejected', requestId: r.data.requestID };
    }

    case 'permission.asked': {
      const r = permissionAskedDataSchema.safeParse(data);
      if (r.success) {
        return {
          type: 'permission.asked',
          requestId: r.data.id,
          permission: r.data.permission,
          patterns: r.data.patterns,
          metadata: r.data.metadata,
          always: r.data.always,
        };
      }
      const identity = permissionAskedIdentitySchema.safeParse(data);
      if (!identity.success) return null;
      return { type: 'permission.unreadable', requestId: identity.data.id };
    }

    case 'permission.replied': {
      const r = permissionRepliedDataSchema.safeParse(data);
      if (!r.success) return null;
      return { type: 'permission.replied', requestId: r.data.requestID };
    }

    case 'suggestion.shown': {
      const r = suggestionShownDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'suggestion.shown',
        requestId: r.data.id,
        text: r.data.text,
        actions: r.data.actions,
        callId: r.data.tool?.callID,
      };
    }

    case 'suggestion.accepted': {
      const r = suggestionAcceptedDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'suggestion.accepted',
        requestId: r.data.requestID,
        index: r.data.index,
        action: r.data.action,
      };
    }

    case 'suggestion.dismissed': {
      const r = suggestionDismissedDataSchema.safeParse(data);
      if (!r.success) return null;
      return { type: 'suggestion.dismissed', requestId: r.data.requestID };
    }

    case 'complete': {
      const r = completeDataSchema.safeParse(data);
      return {
        type: 'stopped',
        reason: 'complete',
        branch: r.success ? r.data.currentBranch : undefined,
      };
    }

    case 'interrupted':
      return { type: 'stopped', reason: 'interrupted' };

    case 'error': {
      const r = errorDataSchema.safeParse(data);
      if (r.success && r.data.fatal) return { type: 'stopped', reason: 'error' };
      return { type: 'warning' };
    }

    case 'wrapper_disconnected':
      return { type: 'stopped', reason: 'disconnected' };

    case 'preparing': {
      const r = preparingDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'preparing',
        step: r.data.step,
        message: r.data.message,
        branch: r.data.branch,
        ...(r.data.version === 2 &&
        r.data.attemptId &&
        r.data.triggerMessageId &&
        r.data.revision !== undefined &&
        r.data.timestamp !== undefined &&
        r.data.action
          ? {
              version: 2 as const,
              attemptId: r.data.attemptId,
              triggerMessageId: r.data.triggerMessageId,
              revision: r.data.revision,
              timestamp: r.data.timestamp,
              action: r.data.action,
              ...(r.data.stepId === undefined ? {} : { stepId: r.data.stepId }),
              ...(r.data.parentStepId === undefined ? {} : { parentStepId: r.data.parentStepId }),
              ...(r.data.kind === undefined ? {} : { kind: r.data.kind }),
              ...(r.data.label === undefined ? {} : { label: r.data.label }),
              ...(r.data.command === undefined ? {} : { command: r.data.command }),
              ...(r.data.commandIndex === undefined ? {} : { commandIndex: r.data.commandIndex }),
              ...(r.data.commandCount === undefined ? {} : { commandCount: r.data.commandCount }),
              ...(r.data.detail === undefined ? {} : { detail: r.data.detail }),
              ...(r.data.snapshotCapturedAt === undefined
                ? {}
                : { snapshotCapturedAt: r.data.snapshotCapturedAt }),
              ...(r.data.output === undefined ? {} : { output: r.data.output }),
              ...(r.data.safeError === undefined ? {} : { safeError: r.data.safeError }),
              ...(r.data.exitCode === undefined ? {} : { exitCode: r.data.exitCode }),
              ...(r.data.attempt === undefined ? {} : { attempt: r.data.attempt }),
              ...(r.data.stepSnapshot === undefined ? {} : { stepSnapshot: r.data.stepSnapshot }),
            }
          : {}),
      };
    }

    case 'autocommit_started': {
      const r = autocommitStartedDataSchema.safeParse(data);
      if (!r.success) return null;
      return { type: 'autocommit_started', messageId: r.data.messageId, message: r.data.message };
    }

    case 'autocommit_completed': {
      const r = autocommitCompletedDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'autocommit_completed',
        repository: r.data.repository,
        messageId: r.data.messageId,
        success: r.data.success,
        message: r.data.message,
        skipped: r.data.skipped,
        commitHash: r.data.commitHash,
        commitMessage: r.data.commitMessage,
        userMessageId: r.data.userMessageId,
        committedAt: r.data.committedAt,
        pushStatus: r.data.pushStatus,
        commitMessageTruncated: r.data.commitMessageTruncated,
      };
    }

    case 'cloud.status': {
      const r = cloudStatusDataSchema.safeParse(data);
      if (!r.success) return null;
      return { type: 'cloud.status', cloudStatus: r.data.cloudStatus };
    }

    case 'cloud.hosted.status': {
      const r = cloudHostedStatusDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'cloud.hosted.status',
        cloudSessionId: r.data.cloudSessionId,
        hostedStorageLimit: r.data.hostedStorageLimit,
      };
    }

    case 'connected': {
      const r = connectedServiceDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'connected',
        ...(r.data.bootstrapPending !== undefined && { bootstrapPending: r.data.bootstrapPending }),
        ...(r.data.ancillaryOmittedItemCount !== undefined && {
          ancillaryOmittedItemCount: r.data.ancillaryOmittedItemCount,
        }),
        ...(r.data.sessionStatus !== undefined && { sessionStatus: r.data.sessionStatus }),
        ...(r.data.cloudStatus !== undefined && { cloudStatus: r.data.cloudStatus }),
        ...(r.data.activeMessageId !== undefined && { activeMessageId: r.data.activeMessageId }),
      };
    }

    case 'bootstrap.complete':
      return z.object({}).safeParse(data).success ? { type: 'bootstrap.complete' } : null;

    case 'commands.available': {
      const r = commandsAvailableDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'commands.available',
        commands: r.data.commands,
        ...(r.data.catalogStatus ? { catalogStatus: r.data.catalogStatus } : {}),
      };
    }

    case 'cloud.message.queued': {
      const r = cloudMessageQueuedDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'cloud.message.queued',
        messageId: r.data.messageId,
        executionId: r.data.executionId,
        content: r.data.content,
      };
    }

    case 'cloud.message.canceled': {
      const r = cloudMessageCanceledDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'cloud.message.canceled',
        messageId: r.data.messageId,
        executionId: r.data.executionId,
      };
    }

    case 'cloud.message.sent': {
      const r = cloudMessageSentDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'cloud.message.sent',
        messageId: r.data.messageId,
        executionId: r.data.executionId,
        ...(r.data.turnType === 'command' ? { turnType: r.data.turnType } : {}),
      };
    }

    case 'cloud.message.completed': {
      const r = cloudMessageCompletedDataSchema.safeParse(data);
      if (!r.success) return null;
      return {
        type: 'cloud.message.completed',
        messageId: r.data.messageId,
        executionId: r.data.executionId,
      };
    }

    case 'cloud.message.failed': {
      const r = cloudMessageFailedDataSchema.safeParse(data);
      if (!r.success) return null;
      const { messageId, executionId, reason: rawReason, attempts } = r.data;
      // `reason` priority: an explicit 'interrupted' tag wins; otherwise a
      // non-null `attempts` count identifies retry exhaustion; everything else
      // is a terminal execution failure. Not gated on `delivery` so the
      // normalizer stays robust to server-side payload variations.
      const reason: 'interrupted' | 'exhausted' | 'execution' =
        rawReason === 'interrupted' ? 'interrupted' : attempts != null ? 'exhausted' : 'execution';
      const error =
        r.data.error !== undefined
          ? extractErrorMessage(r.data.error)
          : rawReason === 'attach_exhausted'
            ? rawReason
            : 'Message delivery failed';
      return {
        type: 'cloud.message.failed',
        messageId,
        executionId,
        ...(r.data.delivery !== undefined && { delivery: r.data.delivery }),
        ...(typeof r.data['accepted'] === 'boolean' && { accepted: r.data['accepted'] }),
        error,
        reason,
        attempts,
        ...((rawReason === 'billing_blocked' || rawReason === 'billing_unavailable') &&
        r.data.billingFailure !== undefined
          ? { billingFailure: r.data.billingFailure }
          : {}),
      };
    }

    default:
      return null;
  }
}

/**
 * Normalize a raw CloudAgentEvent into a typed discriminated union.
 * Returns null for invalid or unrecognized events.
 */
export function normalize(raw: CloudAgentEvent): NormalizedEvent | null {
  if (!isValidCloudAgentEvent(raw)) return null;

  if (raw.streamEventType === 'cloud.worktree.changes.ready') {
    const r = cloudWorktreeChangesReadyDataSchema.safeParse(raw.data);
    if (!r.success) return null;
    return {
      type: 'worktree.changes.ready',
      cloudSessionId: raw.sessionId,
      revision: r.data.revision,
    };
  }

  if (raw.streamEventType === 'cloud.workspace.artifacts.changed') {
    const r = cloudWorkspaceArtifactsChangedDataSchema.safeParse(raw.data);
    if (!r.success) return null;
    return {
      type: 'workspace.artifacts.changed',
      cloudSessionId: raw.sessionId,
      revision: r.data.revision,
    };
  }

  if (raw.streamEventType === 'cloud.workspace.preparation.settled') {
    return { type: 'workspace.preparation.settled', cloudSessionId: raw.sessionId };
  }

  let eventType = raw.streamEventType;
  let data: unknown = raw.data;

  const kilo = kilocodePayloadSchema.safeParse(data);
  if (eventType === 'kilocode' && kilo.success) {
    eventType = kilo.data.type;
    data = kilo.data.properties;
  }

  // Cloud delivery is governed by cloud.message.*, not Kilo's execution queue.
  if (eventType === 'session.queue.changed') return null;

  const event = normalizeInnerEvent(eventType, data);
  if (raw.streamEventType === 'connected' && event?.type === 'connected') {
    return { ...event, cloudSessionId: raw.sessionId };
  }
  if (event?.type === 'cloud.message.queued') {
    const createdAt = Date.parse(raw.timestamp);
    return Number.isFinite(createdAt) ? { ...event, createdAt } : event;
  }
  // Only a completion that carries a storable commit hash gets the envelope
  // timestamp the commit record is anchored to. The schema already dropped a
  // hash that could not be stored, so its presence is the whole test.
  return event?.type === 'autocommit_completed' && event.commitHash !== undefined
    ? { ...event, timestamp: raw.timestamp }
    : event;
}

/**
 * Normalize a CLI event (no CloudAgentEvent envelope).
 * CLI events arrive as {event: string, data: unknown} from UserConnectionDO.
 */
export function normalizeCliEvent(eventType: string, data: unknown): NormalizedEvent | null {
  return normalizeInnerEvent(eventType, data);
}
