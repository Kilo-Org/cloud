/* eslint-disable max-lines, promise/avoid-new, promise/no-multiple-resolved -- Turn loop with a transparent stream-retry tier; the cancellable delay needs a raw, guard-settled promise. */
import { isErrorFinishReason } from '@kilocode/app-shared/utils';
import {
  createAssistantMessage,
  createThinkingBlock,
  createToolResult,
  createUserMessage,
} from './agent-conversation';
import type { AgentConversationEvent } from './agent-conversation';
import { createTurnErrorEvent } from './agent-turn-error';
import { runToolCalls } from './agent-tool-results';
import type { FetchLike } from './kilo-api-url';
import { createGatewayMessageBuilder } from './agent-llm-harness';
import type { KiloGatewayToolCallRequest, KiloGatewayToolDefinition } from './kilo-api-client';
import {
  fetchKiloGatewayChatCompletionStream,
  KiloGatewayHttpError,
  KiloGatewayStreamStalledError,
} from './kilo-api-client';
import type { EvalTabResult } from './tab-debugger';

type ToolCallEvent = Extract<AgentConversationEvent, { readonly type: 'tool-call' }>;
type ToolResultEvent = Extract<AgentConversationEvent, { readonly type: 'tool-result' }>;

export interface TurnUsage {
  readonly costUsd?: number;
  readonly promptTokens: number;
}

export type OnTurnUsage = (usage: TurnUsage) => void;

interface RunLlmTurnOptions<ToolCall extends ToolCallEvent> {
  readonly apiBaseUrl: string;
  readonly appendEvents: (events: AgentConversationEvent[]) => void;
  readonly conversationEvents: AgentConversationEvent[];
  readonly executeToolCall: (toolCall: ToolCall) => Promise<EvalTabResult>;
  readonly fetch: FetchLike;
  readonly isReadOnlyToolCall?: ((toolCall: ToolCall) => boolean) | undefined;
  readonly maxToolRounds: number;
  readonly model: string;
  readonly noResponseMessage: string;
  readonly onUsage?: OnTurnUsage | undefined;
  readonly organizationId?: string | undefined;
  readonly prepareTools?: (() => Promise<KiloGatewayToolDefinition[]>) | undefined;
  readonly retryDelaysMs?: readonly number[] | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly supportsImages?: boolean | undefined;
  readonly thinkingEffort?: string | undefined;
  readonly getToken: () => Promise<string>;
  readonly tools: KiloGatewayToolDefinition[];
  readonly tooManyToolRoundsMessage: string;
  readonly toToolCallEvents: (
    toolCalls: KiloGatewayToolCallRequest[]
  ) => (ToolCall | ToolResultEvent)[];
  readonly updateAssistantMessage: (eventId: string, text: string) => void;
  readonly updateThinkingBlock: (eventId: string, text: string) => void;
  /** Fires with the assistant event id on first content delta; fires undefined when that stream ends. */
  readonly onAssistantStreaming?: ((eventId: string | undefined) => void) | undefined;
}

// Attach the turn's reasoning blocks to the first tool call so the harness can replay them on the assistant tool-call message (providers may require signed/encrypted reasoning for a continuation).
const withReasoningDetails = <ToolCall extends ToolCallEvent>(
  toolCallEvents: ToolCall[],
  reasoningDetails: readonly unknown[] | undefined
): ToolCall[] => {
  const [first, ...rest] = toolCallEvents;

  if (first === undefined || reasoningDetails === undefined || reasoningDetails.length === 0) {
    return toolCallEvents;
  }

  return [{ ...first, reasoningDetails }, ...rest];
};

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === 'AbortError';

const isHighEffort = (thinkingEffort: string | undefined): boolean =>
  thinkingEffort === 'high' || thinkingEffort === 'xhigh' || thinkingEffort === 'max';

const isSignalAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

/** Abort reason for a run whose target tab left the inspectable list: nobody pressed Stop. */
export const TARGET_TAB_UNAVAILABLE_ABORT_REASON = 'kilo-target-tab-unavailable';
export const STOPPED_MESSAGE = 'Stopped.';
const TARGET_TAB_UNAVAILABLE_MESSAGE =
  'The tab you picked closed or is no longer available, so I stopped this turn. Open or pick a tab, then ask again.';

const turnStoppedMessage = (signal: AbortSignal | undefined): string =>
  signal?.reason === TARGET_TAB_UNAVAILABLE_ABORT_REASON
    ? TARGET_TAB_UNAVAILABLE_MESSAGE
    : STOPPED_MESSAGE;

// One transparent retry tier for failures the user cannot act on: a stalled stream, a transient network failure, or a retriable gateway status.
const MAX_STREAM_ATTEMPTS = 3;
export const STREAM_RETRY_DELAYS_MS: readonly number[] = [1000, 4000];
// Coalesce intermediate streaming deltas so a fast SSE stream updates conversation state at a bounded rate instead of cloning store arrays and persisting on every token.
const STREAM_UPDATE_FLUSH_INTERVAL_MS = 50;

const isRetriableStreamError = (error: unknown): boolean => {
  if (error instanceof KiloGatewayStreamStalledError || error instanceof TruncatedCompletionError) {
    return true;
  }
  if (error instanceof KiloGatewayHttpError) {
    return error.status === 429 || error.status >= 500;
  }
  // Fetch network failures surface as TypeError ("Failed to fetch").
  return error instanceof TypeError;
};

// A completion cut short mid-thought (no tool calls to act on) is a provider fault the user cannot fix, so the turn retries it transparently using the gateway's canonical error finish reasons.
// Deterministic rejections are excluded because replaying the identical messages reproduces them: 'model_context_window_exceeded' cannot fit on a retry, and moderation/refusal blocks will block again, so the turn keeps the partial completion instead of burning identical billed attempts.
const NON_RETRIABLE_FINISH_REASONS: ReadonlySet<string> = new Set([
  'model_context_window_exceeded',
  'content_filter',
  'content-filter',
  'refusal',
  'safety',
  'recitation',
  'language',
  'blocklist',
  'prohibited_content',
  'spii',
  'image_safety',
]);
const isTruncatedFinishReason = (finishReason: string): boolean =>
  isErrorFinishReason(finishReason) && !NON_RETRIABLE_FINISH_REASONS.has(finishReason);

class TruncatedCompletionError extends Error {
  constructor(finishReason: string) {
    super(`The model response was cut short (finish reason: ${finishReason}).`);
    this.name = 'TruncatedCompletionError';
  }
}

// Some models announce an action ("Creating the workflow…") and then stop, expecting to be re-invoked. A user would type "continue"; the harness sends that once, invisibly, when a tool-using turn ends on a short, question-free announcement of work. The nudge message is never persisted.
const CONTINUE_NUDGE_TEXT =
  'Continue: finish the request now, in this turn. If everything is already done, state the final result.';
const CONTINUE_NUDGE_MAX_TEXT_LENGTH = 300;
/*
 * First-person intent or a progressive verb at the START of a sentence: the model's own
 * announcement of what it is about to do. An intent clause appended to a message that asks
 * the user to act ("Please stop that session or choose another tab, and I'll read the page.")
 * is a finished answer waiting on the user, and nudging it buys a second billed request.
 * "Let me know" is a sign-off, not work the model is about to do.
 */
const ANNOUNCEMENT_RE =
  /^(?:(?:i'?ll|i will|i'?m \w+ing|i am \w+ing|i am going to|let me(?! know\b)|now i|next i)\b|\w+(?<!th)ing\b[^.!?]*\b(?:workflow|script|search|page|result))/iu;

// A model decorates its announcement with a bullet, Markdown emphasis, quotes, or a short opener ("Sure — I'll create the workflow now."). Those are the same announcements, so the anchor runs after this chrome.
const ANNOUNCEMENT_CHROME_RE = /^[\s"'`>*_#\u2018\u2019\u201C\u201D\u2013\u2014:,-]+/u;
const ANNOUNCEMENT_NUMBER_RE = /^\d+[.)]\s*/u;
/*
 * Short conversational lead-ins a model opens an announcement with. The list is bounded on
 * purpose: every entry is a whole interjection or acknowledgement, matched at a word
 * boundary, and a longer entry precedes the shorter one it starts with ("all right" before
 * "right", "sure thing" before "sure"). A generic "strip whatever precedes the first verb"
 * rule is exactly what the sentence anchor exists to prevent — it would eat the request for
 * the user that makes an answer settled ("Please stop that session or choose another tab,
 * and I'll read the page."), and a new opener is a one-line addition when one shows up.
 */
const ANNOUNCEMENT_OPENER_RE =
  /^(?:all right|alright|sure thing|sure|okay|ok|right|great|perfect|got it|sounds good|of course|no problem|will do|yes|absolutely|first|now|next)\b[\s,:;\u2013\u2014-]*/iu;

const stripAnnouncementChrome = (sentence: string): string =>
  sentence
    .replace(ANNOUNCEMENT_CHROME_RE, '')
    .replace(ANNOUNCEMENT_NUMBER_RE, '')
    .replace(ANNOUNCEMENT_OPENER_RE, '')
    .replace(ANNOUNCEMENT_CHROME_RE, '');

// A real question to the user ends the message with "?"; a mid-text "?" is usually a URL query string (…/search?q=) or code, not a question, so only a trailing "?" suppresses the nudge.
const endsWithQuestion = (text: string): boolean => text.trimEnd().endsWith('?');

const deservesContinueNudge = (lastAssistantText: string): boolean =>
  lastAssistantText.length > 0 &&
  lastAssistantText.length < CONTINUE_NUDGE_MAX_TEXT_LENGTH &&
  !endsWithQuestion(lastAssistantText) &&
  lastAssistantText
    .split(/[.!?]+/u)
    .some(sentence => ANNOUNCEMENT_RE.test(stripAnnouncementChrome(sentence)));

// A turn that ends with thinking but no assistant text and no tool calls never answered the user; the model spent its completion reasoning and stopped. The finish reason is healthy, so the retry tier never sees it — the nudge does.
const endedThinkingOnly = (
  completionEvents: readonly AgentConversationEvent[],
  lastAssistantText: string
): boolean => lastAssistantText.length === 0 && completionEvents.length > 0;

// eslint-disable-next-line promise/avoid-new -- A cancellable timer has no promise-returning primitive to defer to.
const abortableDelay = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  new Promise(resolve => {
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });

export const runLlmTurn = async <ToolCall extends ToolCallEvent>({
  apiBaseUrl,
  appendEvents,
  conversationEvents,
  executeToolCall,
  fetch,
  isReadOnlyToolCall,
  maxToolRounds,
  model,
  noResponseMessage,
  onUsage,
  organizationId,
  prepareTools,
  retryDelaysMs = STREAM_RETRY_DELAYS_MS,
  signal,
  supportsImages = false,
  thinkingEffort,
  getToken,
  tools,
  tooManyToolRoundsMessage,
  toToolCallEvents,
  updateAssistantMessage,
  updateThinkingBlock,
  onAssistantStreaming,
}: RunLlmTurnOptions<ToolCall>): Promise<void> => {
  // A weak model can loop one byte-identical failing tool call for the whole turn (measured: 118 identical run_workflow calls). After the third identical failure the error tells it to stop; a success resets the count.
  const identicalFailureCounts = new Map<string, number>();
  // Some models mutate the arguments slightly each round, so byte-identity never collides and the text escalation never lands; interleaved successes of other tools also defeat a consecutive counter (measured: 50 failing run_workflow calls between healthy snapshots). Count TOTAL failures per tool for the turn: across 812 benchmark attempts no passing attempt exceeded 19; runaway loops hit 118-119. At 25 the turn ends instead of burning billed rounds.
  const MAX_TOOL_FAILURES_PER_TURN = 25;
  const failureTotals = new Map<string, number>();
  // Snapshot the message when the cap trips so later results cannot change it.
  let streakStopMessage: string | undefined = undefined;
  const guardedExecuteToolCall = async (toolCall: ToolCall): Promise<EvalTabResult> => {
    // Key on the call content, not its per-call ids or attached reasoning: repeats must collide.
    const {
      id: _id,
      providerToolCallId: _provider,
      reasoningDetails: _reasoning,
      ...callContent
    } = toolCall as ToolCallEvent & {
      readonly providerToolCallId?: string;
      readonly reasoningDetails?: readonly unknown[];
    };
    const key = JSON.stringify(callContent);
    const result = await executeToolCall(toolCall);
    if (result.ok) {
      identicalFailureCounts.delete(key);
      return result;
    }
    const totalFailures = (failureTotals.get(toolCall.name) ?? 0) + 1;
    failureTotals.set(toolCall.name, totalFailures);
    if (totalFailures >= MAX_TOOL_FAILURES_PER_TURN) {
      streakStopMessage = `Stopped: ${toolCall.name} failed ${String(totalFailures)} times this turn. Something is blocking this approach — please adjust the request or try again.`;
    }
    const count = (identicalFailureCounts.get(key) ?? 0) + 1;
    identicalFailureCounts.set(key, count);
    if (count < 3) {
      return result;
    }
    return {
      error: `${result.error} — You have sent this exact ${toolCall.name} call ${count} times and it keeps failing. Do not send it again. Change the arguments or take a different approach.`,
      ok: false,
    };
  };
  const gatewayMessageBuilder = createGatewayMessageBuilder({ supportsImages });
  const getGatewayChatCompletion = async (
    messages: Awaited<ReturnType<typeof gatewayMessageBuilder.getMessages>>,
    onContentDelta: (delta: string) => void,
    onReasoningDelta: (delta: string) => void
  ) => {
    const [requestTools, token] =
      prepareTools === undefined
        ? ([tools, await getToken()] as const)
        : await Promise.all([prepareTools(), getToken()]);

    return fetchKiloGatewayChatCompletionStream({
      apiBaseUrl,
      // A high-effort model legitimately streams for minutes; anything else past two minutes is a pathological trickle worth cutting and retrying.
      completionTimeoutMs: isHighEffort(thinkingEffort) ? 300_000 : 120_000,
      fetch,
      messages,
      model,
      onContentDelta,
      onReasoningDelta,
      organizationId,
      signal,
      thinkingEffort,
      token,
      tools: requestTools,
    });
  };

  const appendCompletion = async (
    nextEvents: AgentConversationEvent[]
  ): Promise<{
    completionEvents: AgentConversationEvent[];
    finishReason: string | undefined;
    resolvedToolResultEvents: ToolResultEvent[];
    toolCallEvents: ToolCall[];
  }> => {
    const completionEvents: AgentConversationEvent[] = [];
    let streamedText = '';
    let streamedAssistantEventId: string | undefined = undefined;
    let streamedThinkingText = '';
    let streamedThinkingEventId: string | undefined = undefined;
    let didStartAssistantStreaming = false;
    // A retry replaces the streamed text only when its own first delta arrives; a retry that fails outright leaves the previous text in place instead of a permanently empty bubble.
    let resetStreamedTextOnNextDelta = false;
    let resetThinkingTextOnNextDelta = false;
    let pendingContentUpdate = false;
    let pendingThinkingUpdate = false;
    let flushTimer: ReturnType<typeof setTimeout> | undefined = undefined;

    gatewayMessageBuilder.sync(nextEvents, { supportsImages });
    // Build the round's snapshot once so stream retries replay the same messages without rebuilding history.
    const gatewayMessages = gatewayMessageBuilder.getMessages();

    const flushPendingUpdates = (): void => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (pendingContentUpdate && streamedAssistantEventId !== undefined) {
        pendingContentUpdate = false;
        updateAssistantMessage(streamedAssistantEventId, streamedText);
      }
      if (pendingThinkingUpdate && streamedThinkingEventId !== undefined) {
        pendingThinkingUpdate = false;
        updateThinkingBlock(streamedThinkingEventId, streamedThinkingText);
      }
    };

    const scheduleStreamFlush = (): void => {
      if (flushTimer !== undefined) {
        return;
      }
      // Fixed interval, not debounced: deltas keep accumulating while the timer runs and a long continuous stream still flushes progressively.
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        flushPendingUpdates();
      }, STREAM_UPDATE_FLUSH_INTERVAL_MS);
    };

    try {
      const streamOnce = (): Promise<Awaited<ReturnType<typeof getGatewayChatCompletion>>> =>
        getGatewayChatCompletion(
          gatewayMessages,
          delta => {
            if (resetStreamedTextOnNextDelta) {
              resetStreamedTextOnNextDelta = false;
              streamedText = '';
            }
            streamedText += delta;

            if (streamedAssistantEventId === undefined) {
              const assistantEvent = createAssistantMessage(streamedText);

              streamedAssistantEventId = assistantEvent.id;
              didStartAssistantStreaming = true;
              onAssistantStreaming?.(assistantEvent.id);
              completionEvents.push(assistantEvent);
              appendEvents([assistantEvent]);
              return;
            }

            pendingContentUpdate = true;
            scheduleStreamFlush();
          },
          delta => {
            if (resetThinkingTextOnNextDelta) {
              resetThinkingTextOnNextDelta = false;
              streamedThinkingText = '';
            }
            streamedThinkingText += delta;

            if (streamedThinkingEventId === undefined) {
              const thinkingEvent = createThinkingBlock(streamedThinkingText);

              streamedThinkingEventId = thinkingEvent.id;
              completionEvents.push(thinkingEvent);
              appendEvents([thinkingEvent]);
              return;
            }

            pendingThinkingUpdate = true;
            scheduleStreamFlush();
          }
        );

      // Retry keeps the already-created streamed events and re-streams into them: text resets to empty, ids stay stable, so the UI never shows a duplicated or half-doubled message.
      let lastTruncatedCompletion:
        | Awaited<ReturnType<typeof getGatewayChatCompletion>>
        | undefined = undefined;
      const streamWithRetries = async (
        streamAttempt: number
      ): Promise<Awaited<ReturnType<typeof getGatewayChatCompletion>>> => {
        try {
          const completion = await streamOnce();
          // A healthy stream always reports a finish_reason; a stream that ends without one died mid-flight. Either way, with no tool calls there is nothing to act on, so the attempt retries.
          if (
            completion.toolCalls.length === 0 &&
            (completion.finishReason === undefined ||
              isTruncatedFinishReason(completion.finishReason))
          ) {
            lastTruncatedCompletion = completion;
            throw new TruncatedCompletionError(completion.finishReason ?? 'missing');
          }
          return completion;
        } catch (error) {
          if (
            streamAttempt >= MAX_STREAM_ATTEMPTS ||
            !isRetriableStreamError(error) ||
            isSignalAborted(signal)
          ) {
            // When every attempt came back truncated, degrade to the last partial text rather than replacing it with a failure message.
            if (
              error instanceof TruncatedCompletionError &&
              lastTruncatedCompletion !== undefined
            ) {
              return lastTruncatedCompletion;
            }
            throw error;
          }
          flushPendingUpdates();
          resetStreamedTextOnNextDelta = true;
          resetThinkingTextOnNextDelta = true;
          const retryDelayMs = retryDelaysMs[streamAttempt - 1] ?? retryDelaysMs.at(-1) ?? 0;
          await abortableDelay(retryDelayMs, signal);
          if (isSignalAborted(signal)) {
            const abortError = new Error('The user aborted a request.');
            abortError.name = 'AbortError';
            throw abortError;
          }
          return streamWithRetries(streamAttempt + 1);
        }
      };
      const completion = await streamWithRetries(1);
      flushPendingUpdates();

      if (completion.usage !== undefined) {
        onUsage?.(completion.usage);
      }

      if (streamedThinkingEventId !== undefined) {
        const finalStreamedThinkingText = completion.reasoning ?? streamedThinkingText;
        const streamedThinkingEventIndex = completionEvents.findIndex(
          event => event.id === streamedThinkingEventId
        );

        if (streamedThinkingEventIndex !== -1) {
          completionEvents.splice(streamedThinkingEventIndex, 1, {
            id: streamedThinkingEventId,
            text: finalStreamedThinkingText,
            type: 'thinking',
          });
        }
      }

      if (streamedAssistantEventId !== undefined) {
        const finalStreamedText = completion.content ?? streamedText;
        const streamedAssistantEventIndex = completionEvents.findIndex(
          event => event.id === streamedAssistantEventId
        );

        if (streamedAssistantEventIndex !== -1) {
          completionEvents.splice(streamedAssistantEventIndex, 1, {
            id: streamedAssistantEventId,
            role: 'assistant',
            text: finalStreamedText,
            type: 'message',
          });
        }
      }

      // The streamed events were already appended as they arrived and form the prefix of completionEvents, so only the suffix added below is new to the store.
      const streamedEventCount = completionEvents.length;

      // Non-streamed completion.content path: no onAssistantStreaming start/end.
      if (completion.content !== undefined && streamedAssistantEventId === undefined) {
        completionEvents.push(createAssistantMessage(completion.content));
      }

      if (completion.reasoning !== undefined && streamedThinkingEventId === undefined) {
        completionEvents.push(createThinkingBlock(completion.reasoning));
      }

      const turnEvents = toToolCallEvents(completion.toolCalls);
      // A converter can answer a call itself (a safe-mode browser refusal): the exchange is shown and replayed, and the call never executes.
      const resolvedToolResultEvents = turnEvents.filter(
        (event): event is ToolResultEvent => event.type === 'tool-result'
      );
      const resolvedToolCallIds = new Set(resolvedToolResultEvents.map(event => event.toolCallId));
      // The reasoning attaches to the first call of the assistant tool_calls message and must reach the persisted events, so replay carries it.
      const turnToolCallEvents = withReasoningDetails(
        turnEvents.filter((event): event is ToolCall => event.type === 'tool-call'),
        completion.reasoningDetails
      );
      const toolCallEvents = turnToolCallEvents.filter(event => !resolvedToolCallIds.has(event.id));
      // Calls first, then resolved results: an interleaved refusal would split the assistant tool_calls message and leave a call unanswered.
      completionEvents.push(...turnToolCallEvents, ...resolvedToolResultEvents);

      if (completionEvents.length > streamedEventCount) {
        appendEvents(completionEvents.slice(streamedEventCount));
      }

      return {
        completionEvents,
        finishReason: completion.finishReason,
        resolvedToolResultEvents,
        toolCallEvents,
      };
    } finally {
      flushPendingUpdates();
      if (didStartAssistantStreaming) {
        // Explicit clear: callers key collapse chrome off this id being undefined.
        const cleared: string | undefined = undefined;
        onAssistantStreaming?.(cleared);
      }
    }
  };

  try {
    let turnUsedTools = false;
    let continueNudgeSent = false;
    const continueConversation = async (
      nextConversationEvents: AgentConversationEvent[],
      remainingRounds: number
    ): Promise<void> => {
      if (remainingRounds === 0) {
        appendEvents([createAssistantMessage(tooManyToolRoundsMessage)]);
        return;
      }

      const { completionEvents, finishReason, resolvedToolResultEvents, toolCallEvents } =
        await appendCompletion(nextConversationEvents);

      if (completionEvents.length === 0) {
        appendEvents([createAssistantMessage(noResponseMessage)]);
        return;
      }

      nextConversationEvents.push(...completionEvents);

      if (toolCallEvents.length === 0 && resolvedToolResultEvents.length === 0) {
        const lastAssistantText =
          completionEvents
            .toReversed()
            .find(
              (event): event is Extract<AgentConversationEvent, { type: 'message' }> =>
                event.type === 'message' && event.role === 'assistant'
            )?.text ?? '';
        if (
          !continueNudgeSent &&
          // An overflowed prompt cannot fit again with a nudge appended; re-sending it would burn a second billed request on a guaranteed overflow.
          finishReason !== 'model_context_window_exceeded' &&
          remainingRounds > 1 &&
          !isSignalAborted(signal) &&
          (endedThinkingOnly(completionEvents, lastAssistantText) ||
            (turnUsedTools && deservesContinueNudge(lastAssistantText)))
        ) {
          continueNudgeSent = true;
          // Ephemeral: sent to the model, never appended to the stored conversation.
          nextConversationEvents.push(createUserMessage(CONTINUE_NUDGE_TEXT));
          await continueConversation(nextConversationEvents, remainingRounds - 1);
        }
        return;
      }
      turnUsedTools = true;

      if (isSignalAborted(signal)) {
        appendEvents([createAssistantMessage(turnStoppedMessage(signal))]);
        return;
      }

      const executedResultEvents = await runToolCalls(
        toolCallEvents,
        guardedExecuteToolCall,
        signal,
        isReadOnlyToolCall
      );

      // Every call needs a result: a stopped turn leaves the rest unanswered, and a provider rejects a replayed call that never got one.
      // Emit results in the model's call order even when concurrent reads finished out of order or an abort left a gap.
      const resultsByToolCallId = new Map(
        executedResultEvents.map(event => [event.toolCallId, event] as const)
      );
      const toolResultEvents: AgentConversationEvent[] = toolCallEvents.map(
        toolCall =>
          resultsByToolCallId.get(toolCall.id) ??
          createToolResult({
            error: 'Stopped before this tool ran.',
            ok: false,
            toolCallId: toolCall.id,
          })
      );

      if (toolResultEvents.length > 0) {
        appendEvents(toolResultEvents);
        nextConversationEvents.push(...toolResultEvents);
      }

      if (isSignalAborted(signal)) {
        appendEvents([createAssistantMessage(turnStoppedMessage(signal))]);
        return;
      }

      if (streakStopMessage !== undefined) {
        appendEvents([createAssistantMessage(streakStopMessage)]);
        return;
      }

      await continueConversation(nextConversationEvents, remainingRounds - 1);
    };

    await continueConversation([...conversationEvents], maxToolRounds);
  } catch (error) {
    if (isAbortError(error)) {
      appendEvents([createAssistantMessage(turnStoppedMessage(signal))]);
      return;
    }

    appendEvents([createTurnErrorEvent(error)]);
  }
};
