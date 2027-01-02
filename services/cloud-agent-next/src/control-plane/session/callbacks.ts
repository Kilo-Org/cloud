import {
  CALLBACK_QUEUE_MAX_SERIALIZED_BYTES,
  callbackQueueEnvelopeReservedBytes,
  fitCallbackJobToQueueLimit,
  type CallbackJobQueueFitResult,
} from '../../callbacks/queue-payload.js';
import { isWorkspaceCallbackTargetUrl } from '@kilocode/worker-utils/cloud-agent-authority';
import { withTimeout } from '@kilocode/worker-utils';
import { createMessageId } from '../../session/message-id.js';
import {
  CallbackJobSchema,
  interactionCallbackJobSchema,
  type CallbackJob,
  type CallbackQueueJob,
  type CallbackQueueMessage,
  type CallbackQueueTraceContext,
  type CallbackTarget,
} from '../../callbacks/types.js';
import {
  parseQueueTraceContext,
  toQueueTraceCarrier,
} from '../../../../../packages/ai-gateway-secure-proxy-contracts/src/trace';
import {
  clearMessageCallbackTracesExcept,
  parseCallbackTraceContext,
  takeMessageCallbackTrace,
} from './message-callback-trace.js';
import { ChildQuestionSchema } from '@kilocode/worker-utils/cloud-agent-child-callback';
import { renderRecentActivity } from '../../callbacks/recent-activity.js';
import { logger } from '../../logger.js';
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import { projectTerminalClientError } from '../../session/terminal-error-projector.js';
import type { TurnAssistantAnswers } from '../../callbacks/assistant-answer.js';
import { messageFailureText } from './failure-messages.js';
import type { SessionMessage } from './messages.js';
import type { ControlPlaneReportFacts } from './message-settlement.js';
import { projectSettledMessageFailure } from './reports.js';
import { selectWebhookCallbackAuth } from '../../callbacks/callback-auth.js';

export const CALLBACK_OUTBOX_PREFIX = 'callback_outbox:';
export const CALLBACK_ENQUEUE_MAX_ATTEMPTS = 5;
export const CALLBACK_ENQUEUE_RETRY_MS = 30_000;
export const CALLBACK_QUEUE_SEND_TIMEOUT_MS = 10_000;
export const QUESTION_CALLBACK_MAX_PENDING = 4;
export const QUESTION_CALLBACK_MAX_PER_WINDOW = 4;
export const QUESTION_CALLBACK_WINDOW_MS = 60_000;
export const QUESTION_CALLBACK_MAX_PER_SESSION = 20;
export const QUESTION_CALLBACK_MAX_ID_LENGTH = 128;
/** Auxiliary state; deliberately outside the outbox prefix so repair never drains it. */
export const QUESTION_CALLBACK_STATE_KEY = 'callback_question_state';
export const CALLBACK_OUTBOX_CACHE_MAX_ENTRIES = 64;
export const CALLBACK_OUTBOX_CACHE_TTL_MS = 5_000;
const CALLBACK_QUEUE_SEND_BATCH_MAX_MESSAGES = 100;
// Cloudflare Queues limits a batch to 256 KB; keep headroom for queue
// metadata around the serialized sendBatch request.
const CALLBACK_QUEUE_SEND_BATCH_MAX_SERIALIZED_BYTES = 200_000;
const utf8Encoder = new TextEncoder();
// JSON.stringify of a batch array adds the brackets, one comma between entries,
// and the `{"body":…,"contentType":"json"}` wrapper around each message.
const CALLBACK_QUEUE_SEND_BATCH_ARRAY_BRACKETS_BYTES = 2;
const CALLBACK_QUEUE_SEND_BATCH_ENTRY_SEPARATOR_BYTES = 1;
const CALLBACK_QUEUE_SEND_BATCH_ENTRY_OVERHEAD_BYTES = utf8Encoder.encode(
  '{"body":,"contentType":"json"}'
).byteLength;

const QUESTION_CALLBACK_OUTBOX_PREFIX = `${CALLBACK_OUTBOX_PREFIX}question:`;

type QuestionCallbackState = {
  total: number;
  timestamps: number[];
  seenIds: string[];
};

function parseQuestionCallbackState(value: unknown): QuestionCallbackState {
  if (!isRecord(value)) return { total: 0, timestamps: [], seenIds: [] };
  const { total, timestamps: rawTimestamps, seenIds: rawSeenIds } = value;
  if (
    typeof total !== 'number' ||
    !Number.isInteger(total) ||
    total < 0 ||
    !Array.isArray(rawTimestamps) ||
    !Array.isArray(rawSeenIds)
  ) {
    return { total: 0, timestamps: [], seenIds: [] };
  }
  const timestamps: number[] = [];
  for (const timestamp of rawTimestamps) {
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
      return { total: 0, timestamps: [], seenIds: [] };
    }
    timestamps.push(timestamp);
  }
  const seenIds: string[] = [];
  for (const id of rawSeenIds) {
    if (typeof id !== 'string') return { total: 0, timestamps: [], seenIds: [] };
    seenIds.push(id);
  }
  return { total, timestamps, seenIds };
}

type CallbackQueue = Pick<Queue<CallbackQueueMessage>, 'send'> &
  Partial<Pick<Queue<CallbackQueueMessage>, 'sendBatch'>>;
type CallbackStorage = Pick<DurableObjectStorage, 'kv'>;

export type PendingCallbackJob = {
  job: CallbackQueueJob;
  attempts: number;
  dueAt: number;
  /** Validated W3C trace carrier from the message that produced this job, when traced. */
  traceContext?: CallbackQueueTraceContext;
};

/**
 * Terminal callback outbox. One job per drained batch, keyed by the
 * representative terminal message ID.
 */
export type MessageCallbacksDependencies = {
  storage: CallbackStorage;
  getMetadata: () => SessionMetadata | null;
  getCallbackQueue: () => CallbackQueue | undefined;
  /** The provenance the queue consumer verifies; undefined while no key is deployed. */
  signJob?: (job: CallbackQueueMessage) => string | undefined;
  getWebhookCallbackSenderAuth?: () => string | undefined;
  computeAccountLimitCodeEnabled?: () => boolean;
  getTurnAssistantAnswersForUserMessage: (
    sessionId: string,
    kiloSessionId: string,
    parentMessageId: string
  ) => TurnAssistantAnswers;
};

export type MessageCallbacks = {
  persistQuestionCallback(question: unknown): boolean;
  persistDrainedBatchCallback(
    messages: readonly SessionMessage[],
    newlyTerminalMessageIds: ReadonlySet<string>,
    metadata?: SessionMetadata | null,
    facts?: ControlPlaneReportFacts
  ): boolean;
  pendingCallbackCount(): number;
  nextCallbackDueAt(): number | undefined;
  repair(now?: number): Promise<void>;
  invalidate(): void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePendingCallbackJob(value: unknown): PendingCallbackJob | undefined {
  if (!isRecord(value)) return undefined;
  const attempts = value.attempts;
  const dueAt = value.dueAt;
  const job =
    CallbackJobSchema.safeParse(value.job).data ??
    interactionCallbackJobSchema.safeParse(value.job).data;
  if (
    job === undefined ||
    typeof attempts !== 'number' ||
    !Number.isInteger(attempts) ||
    typeof dueAt !== 'number' ||
    !Number.isFinite(dueAt) ||
    attempts < 0 ||
    attempts > CALLBACK_ENQUEUE_MAX_ATTEMPTS
  ) {
    return undefined;
  }
  const traceContext = parseCallbackTraceContext(value.traceContext);
  return {
    job,
    attempts,
    dueAt,
    ...(traceContext === undefined ? {} : { traceContext }),
  };
}

function callbackKey(messageId: string): string {
  return `${CALLBACK_OUTBOX_PREFIX}${messageId}`;
}

function callbackStatus(message: SessionMessage): CallbackJob['payload']['status'] | undefined {
  if (message.state === 'completed') return 'completed';
  if (message.state === 'failed') return 'failed';
  if (message.state === 'cancelled') return 'interrupted';
  return undefined;
}

/** The new message row stores a reason string; a non-control reason is Kilo text. */
function callbackErrorMessage(message: SessionMessage): string | undefined {
  if (message.state === 'completed') return undefined;
  if (message.state === 'cancelled') return 'The message was interrupted';
  return message.reason === null ? 'Environment failed' : messageFailureText(message.reason);
}

function redactCallbackTargetUrl(callbackUrl: string): string {
  try {
    const url = new URL(callbackUrl);
    return url.origin;
  } catch {
    return 'invalid-url';
  }
}

export function lastSeenBranch(metadata: SessionMetadata): string | undefined {
  // The observed branch wins once the agent switches; the requested upstream
  // branch only names what the user asked for at admission.
  return (
    metadata.workspace?.observedBranchName ??
    metadata.workspace?.branchName ??
    metadata.repository?.upstreamBranch
  );
}

type OutboxEntry = [string, PendingCallbackJob | undefined];

type OutboxCache = {
  entries: OutboxEntry[];
  loadedAt: number;
  generation: number;
};

export function createMessageCallbacks(
  dependencies: MessageCallbacksDependencies
): MessageCallbacks {
  const { storage, getMetadata, getCallbackQueue, getTurnAssistantAnswersForUserMessage } =
    dependencies;
  let repairInFlight: Promise<void> | undefined;
  let outboxCache: OutboxCache | undefined;
  let outboxGeneration = 0;

  function loadOutboxEntries(): OutboxEntry[] {
    return Array.from(storage.kv.list<unknown>({ prefix: CALLBACK_OUTBOX_PREFIX }))
      .filter(([key]) => key.startsWith(CALLBACK_OUTBOX_PREFIX))
      .map(([key, value]) => [key, parsePendingCallbackJob(value)]);
  }

  function readOutboxEntries(): OutboxEntry[] {
    const now = Date.now();
    if (
      outboxCache !== undefined &&
      outboxCache.generation === outboxGeneration &&
      now >= outboxCache.loadedAt &&
      now - outboxCache.loadedAt < CALLBACK_OUTBOX_CACHE_TTL_MS
    ) {
      return outboxCache.entries;
    }
    const entries = loadOutboxEntries();
    if (entries.length > CALLBACK_OUTBOX_CACHE_MAX_ENTRIES) {
      outboxCache = undefined;
    } else {
      outboxCache = { entries, loadedAt: now, generation: outboxGeneration };
    }
    return entries;
  }

  function cachePut(key: string, value: PendingCallbackJob, generation = outboxGeneration): void {
    if (outboxCache === undefined || outboxCache.generation !== generation) return;
    const entries = outboxCache.entries.slice();
    const index = entries.findIndex(([entryKey]) => entryKey === key);
    if (index === -1) entries.push([key, value]);
    else entries[index] = [key, value];
    if (entries.length > CALLBACK_OUTBOX_CACHE_MAX_ENTRIES) {
      outboxCache = undefined;
      return;
    }
    outboxCache = { ...outboxCache, entries };
  }

  function cacheDelete(key: string, generation = outboxGeneration): void {
    if (outboxCache === undefined || outboxCache.generation !== generation) return;
    const entries = outboxCache.entries.filter(([entryKey]) => entryKey !== key);
    if (entries.length === outboxCache.entries.length) return;
    outboxCache = { ...outboxCache, entries };
  }

  function invalidate(): void {
    outboxCache = undefined;
    outboxGeneration++;
  }

  function pendingQuestionCount(): number {
    let count = 0;
    for (const [key] of readOutboxEntries()) {
      if (key.startsWith(QUESTION_CALLBACK_OUTBOX_PREFIX)) count++;
    }
    return count;
  }

  function persistQuestionCallback(raw: unknown): boolean {
    const metadata = getMetadata();
    const target = metadata?.callback?.target;
    if (
      !metadata?.parentCloudAgentSessionId ||
      !target ||
      !isWorkspaceCallbackTargetUrl(target.url)
    )
      return false;
    const rawId = isRecord(raw) && typeof raw.id === 'string' ? raw.id : undefined;
    if (rawId !== undefined && rawId.length > QUESTION_CALLBACK_MAX_ID_LENGTH) {
      logger
        .withFields({ sessionId: metadata.identity.sessionId, reason: 'invalid_question' })
        .warn('Child question callback was not queued');
      return false;
    }
    const now = Date.now();
    const state = parseQuestionCallbackState(storage.kv.get(QUESTION_CALLBACK_STATE_KEY));
    const activeTimestamps = state.timestamps.filter(
      timestamp => now - timestamp < QUESTION_CALLBACK_WINDOW_MS
    );
    if (
      state.total >= QUESTION_CALLBACK_MAX_PER_SESSION ||
      activeTimestamps.length >= QUESTION_CALLBACK_MAX_PER_WINDOW ||
      pendingQuestionCount() >= QUESTION_CALLBACK_MAX_PENDING
    ) {
      return false;
    }
    const parsed = ChildQuestionSchema.safeParse(raw);
    if (!parsed.success) {
      logger
        .withFields({ sessionId: metadata.identity.sessionId, reason: 'invalid_question' })
        .warn('Child question callback was not queued');
      return false;
    }
    const question = parsed.data;
    if (question.id.length > QUESTION_CALLBACK_MAX_ID_LENGTH) {
      logger
        .withFields({ sessionId: metadata.identity.sessionId, reason: 'invalid_question' })
        .warn('Child question callback was not queued');
      return false;
    }
    const key = callbackKey(`question:${question.id}`);
    if (state.seenIds.includes(question.id) || storage.kv.get(key) !== undefined) return false;
    const job = {
      type: 'interaction' as const,
      target: {
        url: target.launchingSessionId ? `workspace:${target.launchingSessionId}` : target.url,
      },
      parentSession: { userId: metadata.identity.userId, messageId: createMessageId() },
      payload: { cloudAgentSessionId: metadata.identity.sessionId, question },
    };
    const serializedBytes = new TextEncoder().encode(JSON.stringify(job)).byteLength;
    if (serializedBytes > CALLBACK_QUEUE_MAX_SERIALIZED_BYTES) {
      logger
        .withFields({
          sessionId: metadata.identity.sessionId,
          reason: 'queue_payload_too_large',
          serializedBytes,
          maxSerializedBytes: CALLBACK_QUEUE_MAX_SERIALIZED_BYTES,
        })
        .warn('Child question callback was not queued');
      return false;
    }
    const pending: PendingCallbackJob = { job, attempts: 0, dueAt: now };
    storage.kv.put<PendingCallbackJob>(key, pending);
    cachePut(key, pending);
    storage.kv.put<QuestionCallbackState>(QUESTION_CALLBACK_STATE_KEY, {
      total: state.total + 1,
      timestamps: [...activeTimestamps, now],
      seenIds: [...state.seenIds, question.id],
    });
    return true;
  }

  function buildJob(
    message: SessionMessage,
    metadata: SessionMetadata,
    target: CallbackTarget,
    facts?: ControlPlaneReportFacts
  ): CallbackJob | undefined {
    const status = callbackStatus(message);
    if (!status) return undefined;

    const sessionId = metadata.identity.sessionId;
    const kiloSessionId = metadata.auth.kiloSessionId;
    let lastAssistantMessageText: string | undefined;
    let recentActivity: string | undefined;
    if (status === 'completed' && kiloSessionId) {
      let turnAnswers: TurnAssistantAnswers | undefined;
      try {
        turnAnswers = getTurnAssistantAnswersForUserMessage(
          sessionId,
          kiloSessionId,
          message.messageId
        );
        lastAssistantMessageText = turnAnswers.finalAnswer?.text.trim() || undefined;
      } catch {
        lastAssistantMessageText = undefined;
        logger
          .withFields({ sessionId, messageId: message.messageId })
          .warn('Unable to include the assistant answer in the callback snapshot');
      }
      if (turnAnswers !== undefined) {
        try {
          recentActivity = renderRecentActivity(turnAnswers.recentAnswers);
        } catch {
          logger
            .withFields({ sessionId, messageId: message.messageId })
            .warn('Unable to include recent activity in the callback snapshot');
        }
      }
    }
    // The classification is derived from the message alone; settlement facts
    // only enrich it (workspace subtype, assistant reason, provider ownership).
    // Every terminal callback carries the structured failure, matching the
    // shared safe-failure projection.
    const failure = projectSettledMessageFailure(message, facts ?? {}, {
      computeAccountLimitCode: dependencies.computeAccountLimitCodeEnabled?.() ?? false,
    });
    // A workspace subtype carries a specific cause ("Repository clone timed
    // out"); the generic control reason would hide it from receivers that match
    // on error text. Non-workspace failures keep the friendlier control copy.
    const errorMessage =
      facts?.workspaceSubtype !== undefined && failure?.message
        ? failure.message
        : callbackErrorMessage(message);

    return {
      target: structuredClone(target),
      ...(isWorkspaceCallbackTargetUrl(target.url)
        ? { parentSession: { userId: metadata.identity.userId, messageId: createMessageId() } }
        : {}),
      payload: {
        sessionId,
        cloudAgentSessionId: sessionId,
        executionId: message.messageId,
        messageId: message.messageId,
        status,
        ...(errorMessage ? { errorMessage } : {}),
        ...(failure === undefined ? {} : { failure, failureStage: failure.stage }),
        ...(status === 'completed'
          ? {}
          : {
              clientError: projectTerminalClientError({
                status,
                error: errorMessage,
                failureCode: failure?.code,
                failureStage: failure?.stage,
              }),
            }),
        lastSeenBranch: lastSeenBranch(metadata),
        kiloSessionId,
        lastAssistantMessageText,
        recentActivity,
        ...(status === 'completed' && facts?.gateResult !== undefined
          ? { gateResult: facts.gateResult }
          : {}),
        idempotencyKey: message.messageId,
      },
    };
  }

  function persistTerminalCallback(
    message: SessionMessage,
    metadata = getMetadata(),
    facts?: ControlPlaneReportFacts,
    traceContext?: CallbackQueueTraceContext
  ): boolean {
    const target = metadata?.callback?.target;
    if (!target || callbackStatus(message) === undefined) return false;

    const key = callbackKey(message.messageId);
    if (storage.kv.get<unknown>(key) !== undefined) return false;

    let fittedJob: CallbackJobQueueFitResult;
    try {
      const job = buildJob(message, metadata, target, facts);
      if (!job) return false;
      const webhookAuth = selectWebhookCallbackAuth(
        dependencies.getWebhookCallbackSenderAuth?.(),
        target
      );
      if (webhookAuth !== undefined) job.webhookAuth = webhookAuth;
      fittedJob = fitCallbackJobToQueueLimit(job, callbackQueueEnvelopeReservedBytes(traceContext));
      if (fittedJob.status === 'too-large') {
        logger
          .withFields({
            sessionId: metadata.identity.sessionId,
            messageId: message.messageId,
            serializedByteLength: fittedJob.serializedByteLength,
            maximumByteLength: fittedJob.maximumByteLength,
          })
          .error('Abandoned callback job that cannot fit queue size limit');
        return false;
      }
    } catch {
      logger
        .withFields({ sessionId: metadata.identity.sessionId, messageId: message.messageId })
        .error('Abandoned callback job that could not be prepared');
      return false;
    }
    if (fittedJob.status !== 'ready') return false;
    const pending: PendingCallbackJob = {
      job: structuredClone(fittedJob.job),
      attempts: 0,
      dueAt: Date.now(),
      ...(traceContext === undefined ? {} : { traceContext }),
    };
    storage.kv.put<PendingCallbackJob>(key, pending);
    cachePut(key, pending);
    return true;
  }

  function persistDrainedBatchCallback(
    messages: readonly SessionMessage[],
    newlyTerminalMessageIds: ReadonlySet<string>,
    metadata = getMetadata(),
    facts?: ControlPlaneReportFacts
  ): boolean {
    if (newlyTerminalMessageIds.size === 0) return false;
    let representative: SessionMessage | undefined;
    const openMessageIds = new Set<string>();
    for (const message of messages) {
      if (callbackStatus(message) !== undefined) representative = message;
      else if (message.state === 'queued' || message.state === 'accepted') {
        openMessageIds.add(message.messageId);
      }
    }
    if (!representative) return false;
    // A terminal message earlier than the latest terminal message can never
    // become the batch representative, so drop its trace immediately even
    // while open messages keep the session from draining. Open messages keep
    // their traces for their own future settlement.
    if (openMessageIds.size > 0) {
      const keepMessageIds = new Set(openMessageIds);
      keepMessageIds.add(representative.messageId);
      clearMessageCallbackTracesExcept(storage, keepMessageIds);
      return false;
    }
    const traceContext = takeMessageCallbackTrace(storage, representative.messageId);
    clearMessageCallbackTracesExcept(storage, new Set<string>());
    // The facts belong to this settlement; only apply them when the
    // representative is the message that settlement terminalized.
    const representativeFacts =
      facts !== undefined && newlyTerminalMessageIds.has(representative.messageId)
        ? facts
        : undefined;
    return persistTerminalCallback(representative, metadata, representativeFacts, traceContext);
  }

  function pendingEntries(): OutboxEntry[] {
    return readOutboxEntries();
  }

  function pendingCallbackCount(): number {
    return pendingEntries().length;
  }

  function nextCallbackDueAt(): number | undefined {
    const entries = pendingEntries();
    let next: number | undefined;
    for (const [, pending] of entries) {
      if (!pending || pending.attempts >= CALLBACK_ENQUEUE_MAX_ATTEMPTS) {
        next = Math.min(next ?? Date.now(), Date.now());
        continue;
      }
      next = Math.min(next ?? pending.dueAt, pending.dueAt);
    }
    return next;
  }

  function logEnqueueFailure(job: CallbackQueueJob, attempts: number, abandoned: boolean): void {
    logger
      .withFields({
        sessionId: job.payload.cloudAgentSessionId,
        ...('type' in job
          ? { status: job.type }
          : { messageId: job.payload.messageId, status: job.payload.status }),
        attempts,
        callbackTarget: redactCallbackTargetUrl(job.target.url),
      })
      .error(abandoned ? 'Callback enqueue abandoned' : 'Callback enqueue failed; retry scheduled');
  }

  async function runRepair(now: number): Promise<void> {
    const generation = outboxGeneration;
    const entries = loadOutboxEntries();
    outboxCache =
      entries.length > CALLBACK_OUTBOX_CACHE_MAX_ENTRIES
        ? undefined
        : { entries, loadedAt: Date.now(), generation };
    const queue = getCallbackQueue();
    type ReadyEntry = {
      key: string;
      parsed: PendingCallbackJob;
      attempts: number;
      message: CallbackQueueMessage;
    };
    const ready: ReadyEntry[] = [];

    function failEnqueue(key: string, parsed: PendingCallbackJob, attempts: number): void {
      if (attempts >= CALLBACK_ENQUEUE_MAX_ATTEMPTS) {
        logEnqueueFailure(parsed.job, attempts, true);
        storage.kv.delete(key);
        cacheDelete(key, generation);
      } else {
        logEnqueueFailure(parsed.job, attempts, false);
      }
    }

    function deferUnsent(entry: ReadyEntry): void {
      const deferred: PendingCallbackJob = {
        ...entry.parsed,
        dueAt: now + CALLBACK_ENQUEUE_RETRY_MS,
      };
      storage.kv.put(entry.key, deferred);
      cachePut(entry.key, deferred, generation);
    }

    async function sendWithDeadline(
      send: () => Promise<unknown>
    ): Promise<'sent' | 'rejected' | 'timedOut'> {
      let timedOut = false;
      try {
        const operation = send();
        await withTimeout(
          operation,
          CALLBACK_QUEUE_SEND_TIMEOUT_MS,
          'Callback queue send timed out',
          () => {
            timedOut = true;
          }
        );
        return 'sent';
      } catch {
        return timedOut ? 'timedOut' : 'rejected';
      }
    }

    for (const [key, parsed] of entries) {
      if (!parsed) {
        logger
          .withFields({ keyPrefix: CALLBACK_OUTBOX_PREFIX })
          .error('Invalid callback outbox job');
        storage.kv.delete(key);
        cacheDelete(key, generation);
        continue;
      }
      if (parsed.attempts >= CALLBACK_ENQUEUE_MAX_ATTEMPTS) {
        logEnqueueFailure(parsed.job, parsed.attempts, true);
        storage.kv.delete(key);
        cacheDelete(key, generation);
        continue;
      }
      if (parsed.dueAt > now) continue;

      const attempts = parsed.attempts + 1;
      const reserved: PendingCallbackJob = {
        ...parsed,
        attempts,
        dueAt: now + CALLBACK_ENQUEUE_RETRY_MS,
      };
      storage.kv.put(key, reserved);
      cachePut(key, reserved, generation);

      if (!queue) {
        failEnqueue(key, parsed, attempts);
        continue;
      }

      try {
        const trace = parseQueueTraceContext(parsed.traceContext);
        const carrier = toQueueTraceCarrier(trace);
        const traced: CallbackQueueMessage =
          carrier.trace_context === undefined
            ? parsed.job
            : { ...parsed.job, trace_context: carrier.trace_context };
        const provenance = dependencies.signJob?.(traced);
        const message = provenance === undefined ? traced : { ...traced, provenance };
        ready.push({ key, parsed, attempts, message });
      } catch {
        failEnqueue(key, parsed, attempts);
      }
    }

    if (ready.length === 0 || !queue) return;

    const sendBatch = queue.sendBatch;
    if (typeof sendBatch !== 'function') {
      for (let index = 0; index < ready.length; index += 1) {
        const entry = ready[index];
        const outcome = await sendWithDeadline(() => queue.send(entry.message));
        if (outcome === 'sent') {
          storage.kv.delete(entry.key);
          cacheDelete(entry.key, generation);
        } else if (outcome === 'rejected') {
          failEnqueue(entry.key, entry.parsed, entry.attempts);
        } else {
          failEnqueue(entry.key, entry.parsed, entry.attempts);
          for (const unsent of ready.slice(index + 1)) {
            deferUnsent(unsent);
          }
          return;
        }
      }
      return;
    }
    const batchSender = sendBatch;

    type BatchMessage = { body: CallbackQueueMessage; contentType: 'json' };

    function buildBatchMessages(entries: ReadyEntry[]): BatchMessage[] {
      return entries.map(entry => ({ body: entry.message, contentType: 'json' }));
    }

    async function flush(entries: ReadyEntry[]): Promise<'continued' | 'timedOut'> {
      const outcome = await sendWithDeadline(() =>
        batchSender.call(queue, buildBatchMessages(entries))
      );
      if (outcome === 'sent') {
        for (const entry of entries) {
          storage.kv.delete(entry.key);
          cacheDelete(entry.key, generation);
        }
        return 'continued';
      }
      for (const entry of entries) {
        failEnqueue(entry.key, entry.parsed, entry.attempts);
      }
      return outcome === 'timedOut' ? 'timedOut' : 'continued';
    }

    const prepared = ready.map(entry => ({
      entry,
      serializedBytes: utf8Encoder.encode(JSON.stringify(entry.message)).byteLength,
    }));

    const batches: ReadyEntry[][] = [];
    let batch: ReadyEntry[] = [];
    let batchBytes = CALLBACK_QUEUE_SEND_BATCH_ARRAY_BRACKETS_BYTES;
    for (const { entry, serializedBytes } of prepared) {
      if (
        batch.length > 0 &&
        (batch.length >= CALLBACK_QUEUE_SEND_BATCH_MAX_MESSAGES ||
          batchBytes +
            CALLBACK_QUEUE_SEND_BATCH_ENTRY_SEPARATOR_BYTES +
            CALLBACK_QUEUE_SEND_BATCH_ENTRY_OVERHEAD_BYTES +
            serializedBytes >
            CALLBACK_QUEUE_SEND_BATCH_MAX_SERIALIZED_BYTES)
      ) {
        batches.push(batch);
        batch = [];
        batchBytes = CALLBACK_QUEUE_SEND_BATCH_ARRAY_BRACKETS_BYTES;
      }
      if (batch.length > 0) {
        batchBytes += CALLBACK_QUEUE_SEND_BATCH_ENTRY_SEPARATOR_BYTES;
      }
      batch.push(entry);
      batchBytes += CALLBACK_QUEUE_SEND_BATCH_ENTRY_OVERHEAD_BYTES + serializedBytes;
    }
    if (batch.length > 0) {
      batches.push(batch);
    }

    for (let index = 0; index < batches.length; index += 1) {
      const outcome = await flush(batches[index]);
      if (outcome === 'timedOut') {
        for (const unsent of batches.slice(index + 1).flat()) {
          deferUnsent(unsent);
        }
        return;
      }
    }
  }

  function repair(now = Date.now()): Promise<void> {
    if (repairInFlight) return repairInFlight;
    const pending = runRepair(now).finally(() => {
      repairInFlight = undefined;
    });
    repairInFlight = pending;
    return pending;
  }

  return {
    persistQuestionCallback,
    persistDrainedBatchCallback,
    pendingCallbackCount,
    nextCallbackDueAt,
    repair,
    invalidate,
  };
}

export function parseCallbackOutboxValue(value: unknown): PendingCallbackJob | undefined {
  return parsePendingCallbackJob(value);
}

export function callbackOutboxKey(messageId: string): string {
  return callbackKey(messageId);
}
