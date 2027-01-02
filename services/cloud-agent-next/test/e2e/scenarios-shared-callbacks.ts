/**
 * Shared callback scenarios.
 *
 * These assert the Worker's outbound callback delivery (`src/callbacks/`)
 * against whichever `callbacks` capability the profile provides: a host HTTP
 * sink under local Docker, or the e2e surface sink (`POST /__e2e/callbacks`)
 * over HTTP. The public grouped `start` schema rejects `callbackTarget`, so each
 * scenario boots the session on the control plane and then registers the sink
 * through the internal `updateSession` endpoint — the same path
 * `control-plane-callbacks` uses and `services/code-review-infra` uses on
 * continuations — authenticating with the shared e2e `INTERNAL_API_SECRET` as
 * `x-internal-api-key` plus a valid JWT.
 *
 * The bounded `slow` hold self-terminates, needs no global release, and the
 * fake request baseline is captured before the hold starts so readiness is
 * attributed to that hold.
 */

import assert from 'node:assert/strict';
import { ClientErrorSchema } from '@kilocode/worker-utils/client-error';
import { CloudAgentSafeFailureSchema } from '@kilocode/worker-utils/cloud-agent-failure';
import {
  fakeDirective,
  getMessageResult,
  interruptSession,
  isMessageCompleted,
  messageIdFromEvent,
  messagePhase,
  openConnectedStream,
  sendMessage,
  startSession,
  updateSessionCallbackTarget,
  type ApiVersion,
  type DriverConfig,
  type StreamConnection,
  type StreamEvent,
} from './client.js';
import type { LifecycleArgs, LifecycleResult } from './lifecycle.js';
import { assistantChildMessageIds, type SharedScenario } from './scenarios-shared.js';
import {
  createScenarioDeadline,
  sessionSandboxObservation,
  startPacedHoldTurn,
  trackStartedSession,
  type ScenarioDeadline,
} from './scenarios-shared-runtime.js';
import { requireWorktreeSessionIdentity } from './public-surface-support.js';
import {
  sinkCallbackTarget,
  type CallbackPayload,
  type CallbackSink,
  type ScenarioEnvironment,
  type SessionSandboxObservation,
} from './scenario-capabilities.js';

const CALLBACK_COMPLETION_TIMEOUT_MS = 300_000;
const CALLBACK_BATCH_TIMEOUT_MS = 300_000;
const CALLBACK_INTERRUPT_TIMEOUT_MS = 300_000;
/** Boot/container budget, consumed before the action window starts. */
const CONTAINER_BUDGET_MS = 120_000;
/** Completion-scenario container budget, preserved from its original inline bound. */
const CALLBACK_COMPLETION_CONTAINER_BUDGET_MS = 60_000;
/** Bound for the fast warm-up turn that proves the container is ready. */
const BOOT_TERMINAL_BUDGET_MS = 120_000;
/** Bound for the paced-progress readiness wait; the slow hold outlasts it. */
const PACED_PROGRESS_BUDGET_MS = 60_000;
/** Bound for one callback read/wait, capped by remaining scenario time. */
const CALLBACK_WAIT_MS = 20_000;
/**
 * Slack over the callback sink's own timeout for the enclosing deadline
 * backstop, so "no callback within 20s" is reported instead of a deadline error.
 */
const CALLBACK_WAIT_SLACK_MS = 1_000;
/** Bounded cleanup after a failed body. */
const CLEANUP_TIMEOUT_MS = 15_000;

/**
 * Bound one callback wait by the sink's own timeout and the remaining scenario
 * budget, and pass the per-operation signal. The single owner of the callback
 * wait cap, so a caller cannot accidentally wait unbounded.
 */
async function waitForCallback(
  deadline: ScenarioDeadline,
  sink: CallbackSink,
  label: string,
  predicate: (payload: CallbackPayload) => boolean
): Promise<CallbackPayload | null> {
  const budget = Math.max(1, Math.min(CALLBACK_WAIT_MS, deadline.remaining(label)));
  return deadline.within(
    label,
    signal => sink.waitFor(predicate, budget, signal),
    budget + CALLBACK_WAIT_SLACK_MS
  );
}

/** Read the sink's records under the remaining scenario budget and signal. */
async function readCallbacks(
  deadline: ScenarioDeadline,
  sink: CallbackSink,
  label: string
): Promise<CallbackPayload[]> {
  return deadline.within(label, signal => sink.records(signal));
}

function callbackObservation(
  env: ScenarioEnvironment
): NonNullable<ScenarioEnvironment['callbacks']> {
  if (!env.callbacks) throw new Error('callbacks capability is required');
  return env.callbacks;
}

function payloadsForSession(
  records: CallbackPayload[],
  cloudAgentSessionId: string
): CallbackPayload[] {
  return records.filter(payload => payload.cloudAgentSessionId === cloudAgentSessionId);
}

/**
 * Register the callback sink on a control-plane session through the internal
 * `updateSession` endpoint, after the boot turn has completed. The public
 * grouped `start` rejects `callbackTarget`, so this is the only control-plane
 * way to attach a sink; a rejected update would otherwise let a callback
 * assertion pass vacuously, so a non-`success` result is a hard error.
 */
async function registerCallbackTarget(
  deadline: ScenarioDeadline,
  config: DriverConfig,
  cloudAgentSessionId: string,
  sink: CallbackSink,
  label: string
): Promise<void> {
  const registered = await deadline.within(`${label} callback target`, signal =>
    updateSessionCallbackTarget(config, cloudAgentSessionId, sinkCallbackTarget(sink), signal)
  );
  if (!registered.success) {
    throw new Error(`${label}: updateSession did not accept the callback target`);
  }
}

type CallbackWarmupLabels = {
  start: string;
  stream: string;
  container: string;
  bootTerminal: string;
};

type CallbackWarmupResult =
  | {
      ok: true;
      session: Awaited<ReturnType<typeof startSession>>;
      stream: StreamConnection;
      container: string;
    }
  | { ok: false; reason: 'container'; sessionId: string; stream: StreamConnection }
  | {
      ok: false;
      reason: 'boot-terminal';
      sessionId: string;
      stream: StreamConnection;
      messageId: string;
    };

/**
 * Boot the session on a fast warm-up turn (no callback target yet) and observe
 * its container and completed boot terminal. The caller owns the stream after a
 * successful return or expected failure result. Only an unexpected error escapes
 * after closing a stream this helper opened.
 */
async function bootCallbackWarmup(
  deadline: ReturnType<typeof createScenarioDeadline>,
  config: DriverConfig,
  sandbox: SessionSandboxObservation,
  api: ApiVersion,
  identityLabel: string,
  labels: CallbackWarmupLabels,
  containerBudgetMs: number,
  onSessionCreated: (sessionId: string) => void
): Promise<CallbackWarmupResult> {
  let stream: StreamConnection | undefined;
  try {
    const session = await deadline.within(labels.start, signal =>
      startSession(
        trackStartedSession(config, onSessionCreated),
        { prompt: fakeDirective('echo:warmup'), signal },
        api
      )
    );
    requireWorktreeSessionIdentity(session, identityLabel);
    const bootStream = await deadline.within(labels.stream, signal =>
      openConnectedStream(config, session.cloudAgentSessionId, true, undefined, signal)
    );
    stream = bootStream;

    const container = await deadline.within(labels.container, signal =>
      sandbox.waitForContainer({
        cloudAgentSessionId: session.cloudAgentSessionId,
        kiloSessionId: session.kiloSessionId,
        timeoutMs: Math.max(1, Math.min(containerBudgetMs, deadline.remaining(labels.container))),
        signal,
      })
    );
    if (container === null) {
      return {
        ok: false,
        reason: 'container',
        sessionId: session.cloudAgentSessionId,
        stream: bootStream,
      };
    }

    const bootTerminal = await deadline.within(labels.bootTerminal, () =>
      bootStream.waitForTerminal(BOOT_TERMINAL_BUDGET_MS, session.messageId)
    );
    if (!isMessageCompleted(bootTerminal, session.messageId)) {
      return {
        ok: false,
        reason: 'boot-terminal',
        sessionId: session.cloudAgentSessionId,
        stream: bootStream,
        messageId: session.messageId,
      };
    }
    return { ok: true, session, stream: bootStream, container };
  } catch (error) {
    try {
      stream?.close();
    } catch {
      // A close failure must not replace the helper's error.
    }
    throw error;
  }
}

type CallbackPacedHold = {
  boot: Awaited<ReturnType<typeof startSession>>;
  held: { messageId: string };
  stream: StreamConnection;
  container: string;
  /** Callback count for this session after the warm-up callback settled. */
  callbackBaseline: number;
};

/**
 * Boot the session on a fast warm-up turn (no callback target yet), observe its
 * container, register the callback sink through the internal `updateSession`
 * endpoint, and only then start the bounded `slow` hold. Because the warm-up
 * turn is not a callback-producing turn, the hold's callback is the first the
 * sink sees, so the batch assertions never baseline past a warm-up callback. If
 * this throws after acquiring the stream or session, it closes and interrupts
 * them itself: ownership transfers to the caller only on return.
 */
async function startCallbackPacedHold(
  deadline: ReturnType<typeof createScenarioDeadline>,
  config: DriverConfig,
  sandbox: SessionSandboxObservation,
  api: ApiVersion,
  sink: CallbackSink,
  directive: string,
  label: string
): Promise<CallbackPacedHold> {
  let stream: StreamConnection | undefined;
  let sessionId: string | undefined;
  try {
    const warmup = await bootCallbackWarmup(
      deadline,
      config,
      sandbox,
      api,
      label,
      {
        start: `${label} boot start`,
        stream: `${label} boot stream`,
        container: `${label} container`,
        bootTerminal: `${label} boot terminal`,
      },
      CONTAINER_BUDGET_MS,
      id => {
        sessionId = id;
      }
    );
    if (!warmup.ok) {
      stream = warmup.stream;
      sessionId = warmup.sessionId;
      if (warmup.reason === 'container') {
        throw new Error(`${label}: sandbox did not appear`);
      }
      throw new Error(`${label}: boot turn ${warmup.messageId} did not complete`);
    }
    const { session: boot, stream: bootStream, container } = warmup;
    stream = bootStream;
    sessionId = boot.cloudAgentSessionId;
    // The boot turn carried no callback target; register the sink now so the
    // hold is the first callback-producing turn. The baseline is this session's
    // callback count at registration (zero).
    await registerCallbackTarget(deadline, config, boot.cloudAgentSessionId, sink, label);
    const callbackBaseline = payloadsForSession(
      await readCallbacks(deadline, sink, `${label} callback baseline`),
      boot.cloudAgentSessionId
    ).length;

    const held = await startPacedHoldTurn({
      deadline,
      config,
      cloudAgentSessionId: boot.cloudAgentSessionId,
      directive,
      label,
      budgetMs: PACED_PROGRESS_BUDGET_MS,
      api,
      stream: bootStream,
    });
    return { boot, held, stream: bootStream, container, callbackBaseline };
  } catch (error) {
    try {
      stream?.close();
    } catch {
      // A close failure must not replace the helper's error.
    }
    if (sessionId) {
      await interruptSession(config, sessionId, AbortSignal.timeout(CLEANUP_TIMEOUT_MS)).catch(
        () => {}
      );
    }
    throw error;
  }
}

/**
 * callback-completion: boot a session without a callback target, register the
 * sink through the internal `updateSession` endpoint, then drive the asserted
 * turn and require one callback whose `status` is `completed`, whose `messageId`
 * matches that turn, and whose last-assistant text is the echoed directive.
 */
async function runCallbackCompletion(
  args: LifecycleArgs,
  env: ScenarioEnvironment
): Promise<LifecycleResult> {
  const start = Date.now();
  const {
    config,
    conversation,
    timeoutMs = CALLBACK_COMPLETION_TIMEOUT_MS,
    api = 'unified',
  } = args;
  const scenarioName = 'callback-completion';
  const directive = conversation || 'echo:done';
  const expectedText = directive.startsWith('echo:') ? directive.slice('echo:'.length) : undefined;
  const callbacks = callbackObservation(env);
  const sandbox = sessionSandboxObservation(env);
  const deadline = createScenarioDeadline(start, timeoutMs);

  let sink: CallbackSink | null = null;
  let stream: StreamConnection | null = null;
  let sessionId: string | undefined;
  let completed = false;
  try {
    sink = await deadline.within('callback open', signal => callbacks.open(signal));
    const activeSink = sink;
    const warmup = await bootCallbackWarmup(
      deadline,
      config,
      sandbox,
      api,
      scenarioName,
      {
        start: 'start',
        stream: 'stream',
        container: 'container',
        bootTerminal: 'boot terminal',
      },
      CALLBACK_COMPLETION_CONTAINER_BUDGET_MS,
      id => {
        sessionId = id;
      }
    );
    if (!warmup.ok) {
      stream = warmup.stream;
      sessionId = warmup.sessionId;
      return {
        name: scenarioName,
        conversation,
        ok: false,
        message:
          warmup.reason === 'container'
            ? 'sandbox did not appear'
            : `boot turn ${warmup.messageId} did not complete`,
        events: [...warmup.stream.events],
        durationMs: Date.now() - start,
      };
    }
    const { session, stream: activeStream } = warmup;
    stream = activeStream;
    sessionId = session.cloudAgentSessionId;

    await registerCallbackTarget(
      deadline,
      config,
      session.cloudAgentSessionId,
      activeSink,
      scenarioName
    );

    const sent = await deadline.within('send', signal =>
      sendMessage(
        config,
        {
          cloudAgentSessionId: session.cloudAgentSessionId,
          prompt: fakeDirective(directive),
          signal,
        },
        api
      )
    );

    const terminal = await deadline.within('terminal', () =>
      activeStream.waitForTerminal(deadline.remaining('terminal'), sent.messageId)
    );
    const events = [...activeStream.events];

    if (!terminal) {
      return {
        name: scenarioName,
        conversation,
        ok: false,
        message: 'stream terminated without a terminal event',
        events,
        durationMs: Date.now() - start,
      };
    }

    const payload = await waitForCallback(
      deadline,
      activeSink,
      'callback wait',
      candidate => candidate.messageId === sent.messageId
    );
    if (!payload) {
      return {
        name: scenarioName,
        conversation,
        ok: false,
        message: 'no callback received within the bounded wait',
        events,
        durationMs: Date.now() - start,
      };
    }

    const statusOk = payload.status === 'completed';
    const messageIdOk = payload.messageId === sent.messageId;
    const textOk = expectedText === undefined || payload.lastAssistantMessageText === expectedText;
    const ok = isMessageCompleted(terminal, sent.messageId) && statusOk && messageIdOk && textOk;
    if (!ok) {
      return {
        name: scenarioName,
        conversation,
        ok: false,
        message: `callback mismatch: status=${payload.status} messageIdOk=${messageIdOk} textOk=${textOk} (expected=${JSON.stringify(expectedText)} got=${JSON.stringify(payload.lastAssistantMessageText)})`,
        events,
        durationMs: Date.now() - start,
      };
    }

    const [bootResult, followupResult] = await Promise.all([
      deadline.within('boot result', signal =>
        getMessageResult(config, session.cloudAgentSessionId, session.messageId, signal)
      ),
      deadline.within('follow-up result', signal =>
        getMessageResult(config, session.cloudAgentSessionId, sent.messageId, signal)
      ),
    ]);
    assert.equal(bootResult.status, 'completed', 'boot result status');
    assert.equal(bootResult.failure, undefined, 'boot result must not include a failure');
    const bootAssistant = bootResult.assistant;
    assert.ok(bootAssistant, 'boot result must include an assistant message');
    assert.equal(bootAssistant.text, 'warmup', 'boot result assistant text');
    assert.ok(
      assistantChildMessageIds(activeStream.events, session.messageId).has(bootAssistant.messageId),
      'boot result assistant must answer the boot user message on the stream'
    );
    assert.ok(bootResult.branch, 'boot result must include a non-empty branch');
    assert.equal(bootResult.branch, payload.lastSeenBranch, 'boot result branch and callback');
    assert.equal(bootResult.preparation?.status, 'completed', 'boot result preparation status');
    assert.equal(
      bootResult.preparation?.failedStepLabel,
      undefined,
      'boot result preparation must not include a failed step'
    );

    assert.equal(followupResult.status, 'completed', 'follow-up result status');
    const followupAssistant = followupResult.assistant;
    assert.ok(followupAssistant, 'follow-up result must include an assistant message');
    assert.equal(
      followupAssistant.text,
      payload.lastAssistantMessageText,
      'follow-up result text and callback'
    );
    assert.notEqual(
      followupAssistant.messageId,
      bootAssistant.messageId,
      'follow-up must have a different assistant message'
    );
    assert.equal(
      followupResult.branch,
      payload.lastSeenBranch,
      'follow-up result branch and callback'
    );
    assert.equal(
      followupResult.gateResult,
      payload.gateResult,
      'follow-up result gate and callback'
    );
    completed = true;

    return {
      name: scenarioName,
      conversation,
      ok: true,
      message: `callback status=${payload.status} messageId=${payload.messageId}; boot and follow-up results verified`,
      events: [...activeStream.events],
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      name: scenarioName,
      conversation,
      ok: false,
      message: `threw: ${msg}`,
      events: stream ? [...stream.events] : [],
      durationMs: Date.now() - start,
    };
  } finally {
    if (!completed && sessionId) {
      await interruptSession(config, sessionId).catch(() => {});
    }
    try {
      stream?.close();
    } catch {
      /* best-effort close */
    }
    await sink?.close().catch(() => {});
  }
}

/**
 * The assistant messages on a stream with the user message each answers. A
 * callback finds its text by this parent, so a batch answered under another
 * user message shows here.
 */
function assistantParents(
  events: StreamEvent[]
): Array<{ id: string; parentID: string; textLength: number; firstTextAt?: string }> {
  const parents = new Map<string, string>();
  const texts = new Map<string, { length: number; firstAt: string }>();
  for (const event of events) {
    if (event.streamEventType !== 'kilocode') continue;
    const properties = event.data.properties;
    if (properties === null || typeof properties !== 'object') continue;
    const part = 'part' in properties ? properties.part : undefined;
    if (part !== null && typeof part === 'object') {
      const { messageID, type, text } = part as {
        messageID?: unknown;
        type?: unknown;
        text?: unknown;
      };
      if (type === 'text' && typeof messageID === 'string' && typeof text === 'string') {
        const firstAt = texts.get(messageID)?.firstAt ?? event.timestamp;
        texts.set(messageID, { length: text.length, firstAt });
      }
    }
    const info = 'info' in properties ? properties.info : undefined;
    if (info === null || typeof info !== 'object') continue;
    const { id, parentID, role } = info as { id?: unknown; parentID?: unknown; role?: unknown };
    if (role === 'assistant' && typeof id === 'string' && typeof parentID === 'string') {
      parents.set(id, parentID);
    }
  }
  return [...parents].map(([id, parentID]) => {
    const text = texts.get(id);
    return {
      id,
      parentID,
      textLength: text?.length ?? 0,
      ...(text === undefined ? {} : { firstTextAt: text.firstAt }),
    };
  });
}

/**
 * callback-batch-followup: boot on a fast warm-up turn, hold the next turn on a
 * bounded `slow:90:1000:16`, queue two follow-ups, let the hold complete, and
 * expect one message-correlated callback for the last queued message only; then
 * send a later hot follow-up and expect a fresh second callback, and no extra
 * callback after the batch settles.
 */
async function runCallbackBatchFollowup(
  args: LifecycleArgs,
  env: ScenarioEnvironment
): Promise<LifecycleResult> {
  const start = Date.now();
  const { config, timeoutMs = CALLBACK_BATCH_TIMEOUT_MS, api = 'unified' } = args;
  const scenarioName = 'callback-batch-followup';
  const directive = 'slow:90:1000:16';
  const callbacks = callbackObservation(env);
  const sandbox = sessionSandboxObservation(env);
  const deadline = createScenarioDeadline(start, timeoutMs);

  let sink: CallbackSink | null = null;
  let stream: StreamConnection | null = null;
  let cleanupSessionId: string | undefined;
  let batchCompleted = false;

  const fail = (message: string): LifecycleResult => ({
    name: scenarioName,
    conversation: directive,
    ok: false,
    message,
    events: stream ? [...stream.events] : [],
    durationMs: Date.now() - start,
  });

  try {
    sink = await deadline.within('callback open', signal => callbacks.open(signal));
    const activeSink = sink;
    const hold = await startCallbackPacedHold(
      deadline,
      config,
      sandbox,
      api,
      activeSink,
      directive,
      scenarioName
    );
    stream = hold.stream;
    cleanupSessionId = hold.boot.cloudAgentSessionId;
    const sessionId = hold.boot.cloudAgentSessionId;

    const second = await deadline.within('second send', signal =>
      sendMessage(
        config,
        {
          cloudAgentSessionId: sessionId,
          prompt: fakeDirective('echo:second'),
          signal,
        },
        api
      )
    );
    const third = await deadline.within('third send', signal =>
      sendMessage(
        config,
        {
          cloudAgentSessionId: sessionId,
          prompt: fakeDirective('echo:third'),
          signal,
        },
        api
      )
    );
    if (second.delivery !== 'queued' || third.delivery !== 'queued') {
      return fail(
        `expected queued follow-ups; got second=${second.delivery}, third=${third.delivery}`
      );
    }

    const thirdTerminal = await stream.waitFor(
      event =>
        messagePhase(event) !== null &&
        messagePhase(event) !== 'queued' &&
        messageIdFromEvent(event) === third.messageId,
      deadline.remaining('batch terminal')
    );
    if (!thirdTerminal || messagePhase(thirdTerminal) !== 'completed') {
      return fail(`queued batch did not complete on ${third.messageId}`);
    }

    const firstCallback = await waitForCallback(
      deadline,
      activeSink,
      'batch callback',
      payload => payload.messageId === third.messageId
    );
    const queuedBatchCallbacks = payloadsForSession(
      await readCallbacks(deadline, activeSink, 'batch records'),
      sessionId
    ).slice(hold.callbackBaseline);
    const queuedBatchCallbackIds = queuedBatchCallbacks.map(payload => payload.messageId);
    const batchCallbackOk =
      firstCallback !== null &&
      queuedBatchCallbacks.length === 1 &&
      firstCallback.status === 'completed' &&
      firstCallback.messageId === third.messageId &&
      firstCallback.lastAssistantMessageText === 'third' &&
      !queuedBatchCallbackIds.includes(hold.held.messageId) &&
      !queuedBatchCallbackIds.includes(second.messageId);
    if (!batchCallbackOk) {
      return fail(
        `queued callback batch mismatch: ids=${queuedBatchCallbackIds.join(',') || 'none'} status=${firstCallback?.status ?? 'missing'} text=${JSON.stringify(firstCallback?.lastAssistantMessageText)} ` +
          `held=${hold.held.messageId} second=${second.messageId} third=${third.messageId} ` +
          `assistantParents=${JSON.stringify(assistantParents(stream.events))} ` +
          `callbackKeys=${Object.keys(firstCallback ?? {})
            .sort()
            .join(',')} ` +
          `recentActivityLength=${typeof firstCallback?.recentActivity === 'string' ? firstCallback.recentActivity.length : 'none'} ` +
          `observedAt=${new Date().toISOString()}`
      );
    }

    const afterBatch = await deadline.within('after-batch send', signal =>
      sendMessage(
        config,
        {
          cloudAgentSessionId: sessionId,
          prompt: fakeDirective('echo:after-batch'),
          signal,
        },
        api
      )
    );
    const afterBatchTerminal = await stream.waitFor(
      event =>
        messagePhase(event) !== null &&
        messagePhase(event) !== 'queued' &&
        messageIdFromEvent(event) === afterBatch.messageId,
      deadline.remaining('after-batch terminal')
    );
    if (!afterBatchTerminal || messagePhase(afterBatchTerminal) !== 'completed') {
      return fail(`sequential follow-up did not complete on ${afterBatch.messageId}`);
    }

    const secondCallback = await waitForCallback(
      deadline,
      activeSink,
      'sequential callback',
      payload => payload.messageId === afterBatch.messageId
    );
    const callbackPayloads = payloadsForSession(
      await readCallbacks(deadline, activeSink, 'sequential records'),
      sessionId
    ).slice(hold.callbackBaseline);
    const callbackIds = callbackPayloads.map(payload => payload.messageId);
    const statuses = callbackPayloads.map(payload => payload.status);
    const texts = callbackPayloads.map(payload => payload.lastAssistantMessageText);
    const sequentialOk =
      secondCallback !== null &&
      callbackPayloads.length === 2 &&
      callbackIds[0] === third.messageId &&
      callbackIds[1] === afterBatch.messageId &&
      statuses[0] === 'completed' &&
      statuses[1] === 'completed' &&
      texts[0] === 'third' &&
      texts[1] === 'after-batch';
    if (!sequentialOk) {
      return fail(
        `sequential callback mismatch: ids=${callbackIds.join(',') || 'none'} statuses=${statuses.join(',') || 'none'} texts=${JSON.stringify(texts)}`
      );
    }

    // The two post-baseline callbacks above are already validated, so the
    // expected total is baseline + 2. Reading the count again here would let a
    // callback that arrives during the read become the baseline and hide itself.
    const quietBaseline = hold.callbackBaseline + 2;
    await deadline.within(
      'quiet window',
      () => new Promise<void>(resolve => setTimeout(resolve, 2_000))
    );
    const afterQuiet = payloadsForSession(
      await readCallbacks(deadline, activeSink, 'quiet records'),
      sessionId
    );
    const events = [...stream.events];
    if (afterQuiet.length !== quietBaseline) {
      const extra = afterQuiet[quietBaseline];
      return {
        name: scenarioName,
        conversation: directive,
        ok: false,
        message:
          extra !== undefined
            ? `unexpected extra callback for ${extra.messageId ?? 'unknown message'}`
            : `callback records dropped from ${quietBaseline} to ${afterQuiet.length}`,
        events,
        durationMs: Date.now() - start,
      };
    }

    batchCompleted = true;
    return {
      name: scenarioName,
      conversation: `${directive} + echo:after-batch`,
      ok: true,
      message: `callbacks=${callbackIds.join(' -> ')}`,
      events,
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      name: scenarioName,
      conversation: `${directive} + echo:after-batch`,
      ok: false,
      message: `threw: ${msg}`,
      events: stream ? [...stream.events] : [],
      durationMs: Date.now() - start,
    };
  } finally {
    if (!batchCompleted && cleanupSessionId) {
      await interruptSession(
        config,
        cleanupSessionId,
        AbortSignal.timeout(CLEANUP_TIMEOUT_MS)
      ).catch(() => {});
    }
    try {
      stream?.close();
    } catch {
      /* best-effort close */
    }
    await sink?.close().catch(() => {});
  }
}

/**
 * callback-interrupt: boot on a fast warm-up turn, hold an active execution on a
 * bounded `slow:90:1000:16`, interrupt it, and assert the message-correlated
 * callback fires with `status: 'interrupted'` for that exact `messageId`.
 */
async function runCallbackInterrupt(
  args: LifecycleArgs,
  env: ScenarioEnvironment
): Promise<LifecycleResult> {
  const start = Date.now();
  const { config, timeoutMs = CALLBACK_INTERRUPT_TIMEOUT_MS, api = 'unified' } = args;
  const scenarioName = 'callback-interrupt';
  const directive = 'slow:90:1000:16';
  const callbacks = callbackObservation(env);
  const sandbox = sessionSandboxObservation(env);
  const deadline = createScenarioDeadline(start, timeoutMs);

  let sink: CallbackSink | null = null;
  let stream: StreamConnection | null = null;
  let sessionId: string | undefined;
  let completed = false;

  const fail = (message: string): LifecycleResult => ({
    name: scenarioName,
    conversation: directive,
    ok: false,
    message,
    events: stream ? [...stream.events] : [],
    durationMs: Date.now() - start,
  });

  try {
    sink = await deadline.within('callback open', signal => callbacks.open(signal));
    const activeSink = sink;
    const hold = await startCallbackPacedHold(
      deadline,
      config,
      sandbox,
      api,
      activeSink,
      directive,
      scenarioName
    );
    stream = hold.stream;
    sessionId = hold.boot.cloudAgentSessionId;

    await deadline.within('interrupt', signal =>
      interruptSession(config, hold.boot.cloudAgentSessionId, signal)
    );

    const terminal = await stream.waitForTerminal(
      deadline.remaining('interrupted terminal'),
      hold.held.messageId
    );
    const events = [...stream.events];
    if (!terminal) {
      return fail('no terminal stream event after interrupt');
    }

    const payload = await waitForCallback(
      deadline,
      activeSink,
      'interrupted callback',
      candidate => candidate.messageId === hold.held.messageId
    );
    if (!payload) {
      return fail('no message-correlated callback received after interrupt');
    }

    assert.equal(payload.status, 'interrupted', 'callback status');
    const result = await deadline.within('interrupted result', signal =>
      getMessageResult(config, hold.boot.cloudAgentSessionId, hold.held.messageId, signal)
    );
    const callbackFailure = CloudAgentSafeFailureSchema.parse(payload.failure);
    const callbackClientError = ClientErrorSchema.parse(payload.clientError);
    assert.equal(result.status, 'interrupted', 'interrupted result status');
    assert.ok(result.failure, 'interrupted result must include a failure');
    assert.equal(result.failure.stage, 'interruption', 'interrupted result failure stage');
    assert.equal(result.failure.code, 'user_interrupt', 'interrupted result failure code');
    assert.equal(
      result.failure.stage,
      callbackFailure.stage,
      'interrupted result failure stage and callback'
    );
    assert.equal(
      result.failure.code,
      callbackFailure.code,
      'interrupted result failure code and callback'
    );
    assert.equal(
      result.failure.retryable,
      callbackClientError.retryable,
      'interrupted result retryable and callback'
    );
    assert.equal(typeof payload.lastSeenBranch, 'string', 'callback must include a branch');
    assert.equal(result.branch, payload.lastSeenBranch, 'interrupted result branch and callback');
    completed = true;
    return {
      name: scenarioName,
      conversation: directive,
      ok: true,
      message: `callback status=${payload.status} messageId=${payload.messageId}; interrupted result verified`,
      events,
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      name: scenarioName,
      conversation: directive,
      ok: false,
      message: `threw: ${msg}`,
      events: stream ? [...stream.events] : [],
      durationMs: Date.now() - start,
    };
  } finally {
    if (!completed && sessionId) {
      await interruptSession(config, sessionId, AbortSignal.timeout(CLEANUP_TIMEOUT_MS)).catch(
        () => {}
      );
    }
    try {
      stream?.close();
    } catch {
      /* best-effort close */
    }
    await sink?.close().catch(() => {});
  }
}

export const CALLBACK_SHARED_SCENARIOS: Record<string, SharedScenario> = {
  'callback-completion': {
    name: 'callback-completion',
    requires: ['callbacks', 'sessionSandbox'],
    defaultConversation: 'echo:done',
    defaultApi: 'unified',
    defaultTimeoutMs: CALLBACK_COMPLETION_TIMEOUT_MS,
    run: runCallbackCompletion,
  },
  'callback-batch-followup': {
    name: 'callback-batch-followup',
    requires: ['callbacks', 'sessionSandbox'],
    defaultConversation: '_',
    defaultApi: 'unified',
    defaultTimeoutMs: CALLBACK_BATCH_TIMEOUT_MS,
    disabled:
      'Kilo v1 closes the queued slot for the second follow-up as completed before it answers the third, so the wrapper reports the batch completed early; not fixed for v1 because Cloud Agent moves to Kilo v2',
    run: runCallbackBatchFollowup,
  },
  'callback-interrupt': {
    name: 'callback-interrupt',
    requires: ['callbacks', 'sessionSandbox'],
    defaultConversation: '_',
    defaultApi: 'unified',
    defaultTimeoutMs: CALLBACK_INTERRUPT_TIMEOUT_MS,
    run: runCallbackInterrupt,
  },
};
