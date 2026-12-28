/**
 * Queue-semantics admissions shared by the local Docker and HTTP profiles:
 * `queue-while-busy`, `queue-rapid-fire-no-gate`, `queue-overflow`,
 * `queue-interrupt-clears` and `interrupt-mid-stream`.
 *
 * They run against the Worker over tRPC + WebSocket only. Physical container
 * identity comes from the injected `sessionSandbox` capability, so the same
 * definition works under local Docker and over the e2e HTTP surface.
 *
 * The hold is a bounded `slow:<n>:1000:16` directive, not a parked gate: a slow
 * turn is time-based and self-terminating, so there is no global fake-LLM state
 * to release and no cross-run contamination. The container is booted and
 * observed on a fast warm-up turn **before** the hold starts, so the hold's
 * action window is not consumed by container readiness. Readiness is attributed
 * with `waitForPacedProgress` and the turn must be `running`, never merely
 * `queued`, before the scenario queues or interrupts behind it. `queue-overflow`
 * is the exception: the new plane delivers while its route is `ready`, so it
 * fills during the cold preparation (the only window where messages stay
 * `queued`).
 */

import {
  fakeDirective,
  interruptSession,
  isMessageCompleted,
  messageIdFromEvent,
  messagePhase,
  openConnectedStream,
  sendMessage,
  startSession,
  type ApiVersion,
  type DriverConfig,
  type StreamConnection,
  type StreamEvent,
} from './client.js';
import type { LifecycleArgs, LifecycleResult } from './lifecycle.js';
import type { ScenarioEnvironment, SessionSandboxObservation } from './scenario-capabilities.js';
import {
  createScenarioDeadline,
  sessionSandboxObservation,
  startPacedHoldTurn,
  trackStartedSession,
  type ScenarioDeadline,
} from './scenarios-shared-runtime.js';
import type { SharedScenario } from './scenarios-shared.js';

const QUEUE_TIMEOUT_MS = 240_000;
const QUEUE_OVERFLOW_TIMEOUT_MS = 300_000;
const INTERRUPT_CLEARS_TIMEOUT_MS = 240_000;
const INTERRUPT_MID_STREAM_TIMEOUT_MS = 300_000;
/** Boot/container budget, consumed before the action window starts. */
const CONTAINER_BUDGET_MS = 120_000;
/** Bound for the fast warm-up turn that proves the container is ready. */
const BOOT_TERMINAL_BUDGET_MS = 120_000;
/** Bound for the paced-progress readiness wait; the slow hold outlasts it. */
const PACED_PROGRESS_BUDGET_MS = 60_000;
/** Total budget for filling the pending queue before the 429 must appear. */
const FILL_BUDGET_MS = 90_000;
/**
 * Concurrent fill wave size. The DO serializes admissions, so a burst closes the
 * capacity window before delivery can drain the queue between sends.
 */
const FILL_WAVE_SIZE = 10;
/** Bound on total fill attempts so a pathological drain cannot enqueue without limit. */
const FILL_MAX_ATTEMPTS = 60;
/** Bounded cleanup after a failed body. */
const CLEANUP_TIMEOUT_MS = 15_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type PacedHold = {
  boot: Awaited<ReturnType<typeof startSession>>;
  held: { messageId: string };
  stream: StreamConnection;
  container: string;
};

/**
 * Boot the session on a fast warm-up turn, observe its physical container, and
 * only then start the bounded `slow` hold. The fake request baseline is captured
 * immediately before the hold send so `waitForPacedProgress` attributes a
 * request to it. If this throws after acquiring the stream or session, it closes
 * and interrupts them itself: ownership transfers to the caller only on return.
 */
async function startPacedHold(
  deadline: ScenarioDeadline,
  config: DriverConfig,
  sandbox: SessionSandboxObservation,
  api: ApiVersion,
  directive: string,
  label: string
): Promise<PacedHold> {
  let stream: StreamConnection | undefined;
  let sessionId: string | undefined;
  try {
    const boot = await deadline.within(`${label} boot start`, signal =>
      startSession(
        trackStartedSession(config, id => {
          sessionId = id;
        }),
        { prompt: fakeDirective('echo:warmup'), signal },
        api
      )
    );
    sessionId = boot.cloudAgentSessionId;
    const bootStream = await deadline.within(`${label} boot stream`, signal =>
      openConnectedStream(config, boot.cloudAgentSessionId, true, undefined, signal)
    );
    stream = bootStream;

    const container = await deadline.within(`${label} container`, signal =>
      sandbox.waitForContainer({
        cloudAgentSessionId: boot.cloudAgentSessionId,
        kiloSessionId: boot.kiloSessionId,
        timeoutMs: Math.max(
          1,
          Math.min(CONTAINER_BUDGET_MS, deadline.remaining(`${label} container`))
        ),
        signal,
      })
    );
    if (container === null) throw new Error(`${label}: sandbox did not appear`);

    const bootTerminal = await deadline.within(`${label} boot terminal`, () =>
      bootStream.waitForTerminal(BOOT_TERMINAL_BUDGET_MS, boot.messageId)
    );
    if (!isMessageCompleted(bootTerminal, boot.messageId)) {
      throw new Error(`${label}: boot turn ${boot.messageId} did not complete`);
    }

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
    return { boot, held, stream: bootStream, container };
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
 * Send the paced scenarios' two follow-ups behind the running hold and validate
 * their delivery acknowledgements: only legacy sessions must report `queued`,
 * while the control plane may accept a ready runtime's follow-ups as `sent`.
 */
async function sendPacedFollowUps(input: {
  deadline: ScenarioDeadline;
  config: DriverConfig;
  api: ApiVersion;
  sessionId: string;
}): Promise<
  | {
      ok: true;
      second: Awaited<ReturnType<typeof sendMessage>>;
      third: Awaited<ReturnType<typeof sendMessage>>;
    }
  | { ok: false; message: string }
> {
  const { deadline, config, api, sessionId } = input;
  const second = await deadline.within('second send', signal =>
    sendMessage(
      config,
      { cloudAgentSessionId: sessionId, prompt: fakeDirective('echo:second'), signal },
      api
    )
  );
  const third = await deadline.within('third send', signal =>
    sendMessage(
      config,
      { cloudAgentSessionId: sessionId, prompt: fakeDirective('echo:third'), signal },
      api
    )
  );

  const controlPlane = sessionId.startsWith('workspace_');
  if (!controlPlane && (second.delivery !== 'queued' || third.delivery !== 'queued')) {
    return {
      ok: false,
      message: `expected delivery=queued for both follow-ups; got second=${second.delivery}, third=${third.delivery}`,
    };
  }
  return { ok: true, second, third };
}

/**
 * Wait for every expected message to settle, then assert the FIFO contract the
 * queue scenarios own: each message reaches a `completed` terminal and the
 * `cloud.message.sent` frames appear in the expected order.
 *
 * Completion frames are settled by per-message deliveries the wrapper dispatches
 * concurrently (#6660), so their arrival order is not a contract and is not
 * asserted. In-order *delivery* is the contract, and the DO emits
 * `cloud.message.sent` head-first, so that order is stable.
 */
async function awaitFifoDelivery(input: {
  stream: StreamConnection;
  expected: string[];
  budgetMs: number;
  label: string;
  requiredSent?: string[];
}): Promise<{ ok: boolean; detail: string }> {
  const { stream, expected, budgetMs, label } = input;
  await Promise.all(
    expected.map(messageId =>
      stream.waitFor(
        event =>
          (messagePhase(event) === 'completed' || messagePhase(event) === 'failed') &&
          messageIdFromEvent(event) === messageId,
        Math.max(1, budgetMs)
      )
    )
  );
  const events = stream.events;
  const incomplete = expected.filter(
    messageId => !events.some(event => isMessageCompleted(event, messageId))
  );
  if (incomplete.length > 0) {
    const failed = expected.filter(messageId =>
      events.some(
        event =>
          event.streamEventType === 'cloud.message.failed' &&
          messageIdFromEvent(event) === messageId
      )
    );
    return {
      ok: false,
      detail: `${label}: no completed terminal for ${incomplete.join(', ')}${
        failed.length > 0 ? `; failed for ${failed.join(', ')}` : ''
      }`,
    };
  }
  return checkDeliveryOrder(events, expected, input.requiredSent ?? [], label);
}

function checkDeliveryOrder(
  events: readonly StreamEvent[],
  expected: string[],
  requiredSent: string[],
  label: string
): { ok: boolean; detail: string } {
  const sentOrder = events
    .filter(event => event.streamEventType === 'cloud.message.sent')
    .map(event => messageIdFromEvent(event))
    .filter(
      (messageId): messageId is string => messageId !== undefined && expected.includes(messageId)
    );
  const expectedSent = expected.filter(messageId => sentOrder.includes(messageId));
  const orderOk =
    requiredSent.every(messageId => sentOrder.includes(messageId)) &&
    sentOrder.length === expectedSent.length &&
    sentOrder.every((messageId, index) => messageId === expectedSent[index]);
  return orderOk
    ? { ok: true, detail: `${label}: completed in delivery order ${expectedSent.join(' -> ')}` }
    : {
        ok: false,
        detail: `${label}: delivery order ${sentOrder.join(' -> ') || '(none)'} did not match ${expected.join(' -> ')}`,
      };
}

/**
 * Classify one interrupted follow-up from its settled failure event. The
 * expected delivery is `'sent'` iff `events` holds `cloud.message.sent` for the
 * id, else `'queued'`; `reason` must be `'interrupted'`. A dropped sent frame
 * therefore fails (the failure reports `sent` where no sent was observed), and
 * a never-accepted follow-up that reports `sent` fails too. The detail always
 * names the observed and expected delivery.
 */
function classifyInterruptedDelivery(
  messageId: string,
  failedEvent: StreamEvent | null,
  events: readonly StreamEvent[]
): { ok: boolean; detail: string } {
  const sentObserved = events.some(
    event =>
      event.streamEventType === 'cloud.message.sent' && messageIdFromEvent(event) === messageId
  );
  const expectedDelivery = sentObserved ? 'sent' : 'queued';
  if (!failedEvent) {
    return {
      ok: false,
      detail: `${messageId}: reason=none delivery=none expected=${expectedDelivery} (no cloud.message.failed)`,
    };
  }
  const data = failedEvent.data as
    | { reason?: string; delivery?: string; payload?: { reason?: string; delivery?: string } }
    | undefined;
  const reason = data?.reason ?? data?.payload?.reason;
  const delivery = data?.delivery ?? data?.payload?.delivery;
  return {
    ok: reason === 'interrupted' && delivery === expectedDelivery,
    detail: `${messageId}: reason=${reason ?? 'none'} delivery=${delivery ?? 'none'} expected=${expectedDelivery}`,
  };
}

/**
 * queue-while-busy: enqueue two messages behind a running paced turn, let the
 * hold complete naturally, assert FIFO delivery of the held turn plus both
 * follow-ups. The paced turn is started only after the boot container is ready.
 */
async function queueWhileBusyBody(
  args: LifecycleArgs,
  env: ScenarioEnvironment
): Promise<LifecycleResult> {
  const startedAt = Date.now();
  const { config, conversation, timeoutMs = QUEUE_TIMEOUT_MS, api = 'unified' } = args;
  const scenarioName = 'queue-while-busy';
  const sandbox = sessionSandboxObservation(env);
  const deadline = createScenarioDeadline(startedAt, timeoutMs);
  let stream: StreamConnection | undefined;
  let cleanupSessionId: string | undefined;
  let terminalized = false;

  const fail = (message: string): LifecycleResult => ({
    name: scenarioName,
    conversation,
    ok: false,
    message,
    events: stream ? [...stream.events] : [],
    durationMs: Date.now() - startedAt,
  });

  try {
    const hold = await startPacedHold(
      deadline,
      config,
      sandbox,
      api,
      'slow:60:1000:16',
      scenarioName
    );
    stream = hold.stream;
    cleanupSessionId = hold.boot.cloudAgentSessionId;
    const sessionId = hold.boot.cloudAgentSessionId;

    const followUps = await sendPacedFollowUps({ deadline, config, api, sessionId });
    if (!followUps.ok) return fail(followUps.message);
    const { second, third } = followUps;

    const controlPlane = sessionId.startsWith('workspace_');
    const expectedOrder = [hold.held.messageId, second.messageId, third.messageId];
    const settlement = await awaitFifoDelivery({
      stream,
      expected: expectedOrder,
      budgetMs: deadline.remaining('settlement'),
      label: scenarioName,
      requiredSent: controlPlane ? expectedOrder : undefined,
    });
    const events = [...stream.events];
    stream.close();
    stream = undefined;
    terminalized = settlement.ok;

    return {
      name: scenarioName,
      conversation,
      ok: settlement.ok,
      message: settlement.ok
        ? `session=${hold.boot.cloudAgentSessionId}; successful FIFO: ${expectedOrder.join(' -> ')}`
        : `${settlement.detail}; owned container=${hold.container}`,
      events,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return fail(`threw: ${errorMessage(err)}`);
  } finally {
    try {
      stream?.close();
    } catch {
      // A close failure must not replace the scenario result.
    }
    if (!terminalized && cleanupSessionId) {
      await interruptSession(
        config,
        cleanupSessionId,
        AbortSignal.timeout(CLEANUP_TIMEOUT_MS)
      ).catch(() => {});
    }
  }
}

/**
 * queue-rapid-fire-no-gate: minimal reproducer for queue-while-busy without
 * any gate machinery. Start a session with `echo:first`, immediately send
 * `echo:second` and `echo:third` back-to-back, then wait for the third
 * message's terminal phase. If FIFO holds we have a regression test; if it
 * hangs, dump the wrapper + kilo CLI logs inline for triage.
 */
async function queueRapidFireBody(
  args: LifecycleArgs,
  env: ScenarioEnvironment
): Promise<LifecycleResult> {
  const startedAt = Date.now();
  const { config, conversation, timeoutMs = QUEUE_TIMEOUT_MS, api = 'unified' } = args;
  const scenarioName = 'queue-rapid-fire-no-gate';
  const sandbox = sessionSandboxObservation(env);
  const deadline = createScenarioDeadline(startedAt, timeoutMs);
  let stream: StreamConnection | undefined;

  const fail = (message: string): LifecycleResult => ({
    name: scenarioName,
    conversation,
    ok: false,
    message,
    events: stream ? [...stream.events] : [],
    durationMs: Date.now() - startedAt,
  });

  try {
    const first = await deadline.within('first start', signal =>
      startSession(config, { prompt: fakeDirective('echo:first'), signal }, api)
    );
    stream = await deadline.within('first stream', signal =>
      openConnectedStream(config, first.cloudAgentSessionId, false, undefined, signal)
    );

    // Rapid-fire the follow-ups without waiting for any terminal signal; if
    // the DO happens to be mid-init, these will land in the pending queue
    // with delivery=queued. Either way, FIFO must hold.
    const second = await deadline.within('second send', signal =>
      sendMessage(
        config,
        {
          cloudAgentSessionId: first.cloudAgentSessionId,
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
          cloudAgentSessionId: first.cloudAgentSessionId,
          prompt: fakeDirective('echo:third'),
          signal,
        },
        api
      )
    );

    const container = await deadline.within('container', signal =>
      sandbox.waitForContainer({
        cloudAgentSessionId: first.cloudAgentSessionId,
        kiloSessionId: first.kiloSessionId,
        timeoutMs: Math.max(1, Math.min(CONTAINER_BUDGET_MS, deadline.remaining('container'))),
        signal,
      })
    );
    if (container === null) return fail('new sandbox did not appear');

    const expectedOrder = [first.messageId, second.messageId, third.messageId];
    const settlement = await awaitFifoDelivery({
      stream,
      expected: expectedOrder,
      budgetMs: deadline.remaining('settlement'),
      label: scenarioName,
    });
    const events = [...stream.events];
    stream.close();
    stream = undefined;

    return {
      name: scenarioName,
      conversation,
      ok: settlement.ok,
      message: settlement.ok
        ? `session=${first.cloudAgentSessionId}; successful FIFO: ${expectedOrder.join(' -> ')}; container=${container}`
        : settlement.detail,
      events,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return fail(`threw: ${errorMessage(err)}`);
  } finally {
    try {
      stream?.close();
    } catch {
      // A close failure must not replace the scenario result.
    }
  }
}

/**
 * queue-overflow: fill a cold session's pending queue up to the server bound and
 * assert the next enqueue fails with HTTP 429 (TOO_MANY_REQUESTS /
 * PENDING_QUEUE_FULL), then interrupt to clear it.
 *
 * The new plane delivers a message as soon as its route is `ready` (spec §5), so
 * a message is `queued` only while the route is not ready. Filling immediately
 * after the cold start — while the first preparation is still running — drives
 * the bound deterministically on both planes; the boot message occupies one
 * slot. The interrupt follows the fill at once, so the still-preparing route
 * cannot deliver the queue before it is cleared.
 */
async function queueOverflowBody(
  args: LifecycleArgs,
  _env: ScenarioEnvironment
): Promise<LifecycleResult> {
  const startedAt = Date.now();
  const { config, conversation, timeoutMs = QUEUE_OVERFLOW_TIMEOUT_MS, api = 'unified' } = args;
  const scenarioName = 'queue-overflow';
  const deadline = createScenarioDeadline(startedAt, timeoutMs);
  let stream: StreamConnection | undefined;

  const fail = (message: string): LifecycleResult => ({
    name: scenarioName,
    conversation,
    ok: false,
    message,
    events: stream ? [...stream.events] : [],
    durationMs: Date.now() - startedAt,
  });

  try {
    const boot = await deadline.within('boot start', signal =>
      startSession(config, { prompt: fakeDirective('echo:warmup'), signal }, api)
    );
    const sessionId = boot.cloudAgentSessionId;
    stream = await deadline.within('boot stream', signal =>
      openConnectedStream(config, sessionId, true, undefined, signal)
    );

    // Fill the queue until enqueue starts failing with 429. The limit is
    // server-enforced (PENDING_SESSION_MESSAGE_LIMIT). Post-#6660 a ready runtime
    // accepts queued follow-ups without waiting for the running turn, so the DO
    // drains the pending queue between sequential sends and the limit is seldom
    // reached. Admission is serialized inside the DO, so fire each wave
    // concurrently: a burst closes the capacity window before delivery can drain
    // it, and the overflow admission reliably returns 429. The wave loop stays
    // bounded by the fill budget and an attempt cap, and a rejection observed
    // after the budget is not accepted as evidence.
    const fillBudget = Math.max(
      500,
      Math.min(FILL_BUDGET_MS, deadline.remaining('fill budget') - 2_000)
    );
    const fillDeadlineAt = Date.now() + fillBudget;
    const queuedIds: string[] = [];
    let overflowOk = false;
    let overflowMessage = `no 429 within ${fillBudget}ms fill budget`;
    let fillAttempt = 0;
    while (!overflowOk && fillAttempt < FILL_MAX_ATTEMPTS) {
      const fillRemaining = fillDeadlineAt - Date.now();
      if (fillRemaining <= 0) {
        overflowMessage = `no 429 within ${fillBudget}ms fill budget (${queuedIds.length} queued)`;
        break;
      }
      const waveSize = Math.min(FILL_WAVE_SIZE, FILL_MAX_ATTEMPTS - fillAttempt);
      const results = await Promise.all(
        Array.from({ length: waveSize }, (_, offset) => {
          const attempt = fillAttempt + offset;
          return deadline
            .within(
              `fill-${attempt}`,
              signal =>
                sendMessage(
                  config,
                  {
                    cloudAgentSessionId: sessionId,
                    prompt: fakeDirective(`echo:q${attempt}`),
                    signal,
                  },
                  api
                ),
              fillRemaining
            )
            .then(ack => ({ kind: 'admitted' as const, attempt, ack }))
            .catch((err: unknown) => ({ kind: 'error' as const, attempt, err }));
        })
      );
      fillAttempt += waveSize;
      for (const result of results) {
        if (result.kind === 'admitted') {
          if (result.ack.delivery !== 'queued') {
            return fail(
              `fill-${result.attempt}: expected delivery=queued, got ${result.ack.delivery}`
            );
          }
          queuedIds.push(result.ack.messageId);
          continue;
        }
        // Keep scanning admitted results after a rejection so every message this
        // wave enqueued is tracked by the cleanup barrier; a later after-budget
        // rejection must not overwrite the success message either.
        if (overflowOk) continue;
        const msg = errorMessage(result.err);
        const is429 = msg.includes('429') || /TOO_MANY_REQUESTS|PENDING_QUEUE_FULL/.test(msg);
        if (!is429) throw result.err;
        if (Date.now() > fillDeadlineAt) {
          overflowMessage = `queue rejection observed after the ${fillBudget}ms fill budget`;
          continue;
        }
        overflowOk = true;
        overflowMessage = `filled ${queuedIds.length} before rejection: ${msg.split('—').slice(-1)[0]?.trim() ?? '429'}`;
      }
    }

    // Interrupt after proving capacity. Draining the overflow queue naturally can
    // outlive this row and keep sandbox retry work active while later smoke cases
    // are cold-starting. The interrupt path is already responsible for clearing
    // queued messages, so wait for those durable failure events before returning.
    await deadline.within('interrupt', signal => interruptSession(config, sessionId, signal));
    const activeStream = stream;
    const queuedFailures = await Promise.all(
      queuedIds.map(messageId =>
        activeStream.waitFor(
          event =>
            event.streamEventType === 'cloud.message.failed' &&
            messageIdFromEvent(event) === messageId,
          deadline.remaining(`queued failure ${messageId}`)
        )
      )
    );
    const queueCleared = queuedFailures.every(event => event !== null);
    const events = [...stream.events];
    stream.close();
    stream = undefined;

    return {
      name: scenarioName,
      conversation,
      ok: overflowOk && queueCleared,
      message: overflowOk
        ? `${overflowMessage}; cleanup=${queueCleared ? 'cleared' : 'timed out'}`
        : `expected queue rejection within fill budget; got: ${overflowMessage}`,
      events,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return fail(`threw: ${errorMessage(err)}`);
  } finally {
    try {
      stream?.close();
    } catch {
      // A close failure must not replace the scenario result.
    }
  }
}

/**
 * queue-interrupt-clears: enqueue messages behind a running paced turn, fire
 * `interruptSession` immediately (no pre-interrupt read, wait or sleep), then
 * assert the settlement contract for each follow-up from the stream buffer once
 * both `cloud.message.failed` events are present. Every follow-up must carry
 * `reason: 'interrupted'`, and its `delivery` must be `'sent'` iff the buffer
 * holds `cloud.message.sent` for that id, else `'queued'`. This scenario no
 * longer proves a never-sent clear: post-#6660 a ready runtime can accept a
 * follow-up before the interrupt is processed, so the expected delivery is
 * derived from observed acceptance rather than a pre-interrupt snapshot.
 */
async function queueInterruptClearsBody(
  args: LifecycleArgs,
  env: ScenarioEnvironment
): Promise<LifecycleResult> {
  const startedAt = Date.now();
  const { config, conversation, timeoutMs = INTERRUPT_CLEARS_TIMEOUT_MS, api = 'unified' } = args;
  const scenarioName = 'queue-interrupt-clears';
  const sandbox = sessionSandboxObservation(env);
  const deadline = createScenarioDeadline(startedAt, timeoutMs);
  let stream: StreamConnection | undefined;

  const fail = (message: string): LifecycleResult => ({
    name: scenarioName,
    conversation,
    ok: false,
    message,
    events: stream ? [...stream.events] : [],
    durationMs: Date.now() - startedAt,
  });

  try {
    const hold = await startPacedHold(
      deadline,
      config,
      sandbox,
      api,
      'slow:60:1000:16',
      scenarioName
    );
    stream = hold.stream;
    const sessionId = hold.boot.cloudAgentSessionId;

    const followUps = await sendPacedFollowUps({ deadline, config, api, sessionId });
    if (!followUps.ok) return fail(followUps.message);
    const { second, third } = followUps;

    await deadline.within('interrupt', signal => interruptSession(config, sessionId, signal));

    // Wait for each follow-up's failed event; only then classify from the
    // buffer. A sent frame emitted before the failure is already present.
    const secondFailed = await stream.waitFor(
      e =>
        e.streamEventType === 'cloud.message.failed' && messageIdFromEvent(e) === second.messageId,
      deadline.remaining('second failure')
    );
    const thirdFailed = await stream.waitFor(
      e =>
        e.streamEventType === 'cloud.message.failed' && messageIdFromEvent(e) === third.messageId,
      deadline.remaining('third failure')
    );

    const activeStream = stream;
    const secondResult = classifyInterruptedDelivery(
      second.messageId,
      secondFailed,
      activeStream.events
    );
    const thirdResult = classifyInterruptedDelivery(
      third.messageId,
      thirdFailed,
      activeStream.events
    );
    const order = checkDeliveryOrder(
      activeStream.events,
      [second.messageId, third.messageId],
      [second, third]
        .filter(message => message.delivery === 'sent')
        .map(message => message.messageId),
      scenarioName
    );

    const events = [...activeStream.events];
    stream.close();
    stream = undefined;

    return {
      name: scenarioName,
      conversation,
      ok: secondResult.ok && thirdResult.ok && order.ok,
      message: `${secondResult.detail}; ${thirdResult.detail}; ${order.detail}`,
      events,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return fail(`threw: ${errorMessage(err)}`);
  } finally {
    try {
      stream?.close();
    } catch {
      // A close failure must not replace the scenario result.
    }
  }
}

/**
 * interrupt-mid-stream: complement to `queue-interrupt-clears`. Here the
 * interrupt fires while a turn is ACTIVELY streaming (not queued). Assert
 * the active message surfaces `cloud.message.failed` with
 * `reason === 'interrupted'` and `delivery !== 'queued'`.
 */
async function interruptMidStreamBody(
  args: LifecycleArgs,
  env: ScenarioEnvironment
): Promise<LifecycleResult> {
  const startedAt = Date.now();
  const {
    config,
    conversation,
    timeoutMs = INTERRUPT_MID_STREAM_TIMEOUT_MS,
    api = 'unified',
  } = args;
  const scenarioName = 'interrupt-mid-stream';
  const sandbox = sessionSandboxObservation(env);
  const deadline = createScenarioDeadline(startedAt, timeoutMs);
  let stream: StreamConnection | undefined;

  const fail = (message: string): LifecycleResult => ({
    name: scenarioName,
    conversation,
    ok: false,
    message,
    events: stream ? [...stream.events] : [],
    durationMs: Date.now() - startedAt,
  });

  try {
    const hold = await startPacedHold(
      deadline,
      config,
      sandbox,
      api,
      'slow:90:1000:16',
      scenarioName
    );
    stream = hold.stream;
    const sessionId = hold.boot.cloudAgentSessionId;

    await deadline.within('interrupt', signal => interruptSession(config, sessionId, signal));

    const failed = await stream.waitFor(
      e =>
        e.streamEventType === 'cloud.message.failed' &&
        messageIdFromEvent(e) === hold.held.messageId,
      deadline.remaining('active failure')
    );
    const events = [...stream.events];

    if (!failed) {
      return fail(`no cloud.message.failed for active message ${hold.held.messageId}`);
    }

    const data = failed.data as
      | { reason?: string; delivery?: string; payload?: { reason?: string; delivery?: string } }
      | undefined;
    const reason = data?.reason ?? data?.payload?.reason;
    const delivery = data?.delivery ?? data?.payload?.delivery;
    const ok = reason === 'interrupted' && delivery !== 'queued';

    return {
      name: scenarioName,
      conversation,
      ok,
      message: `reason=${reason ?? 'none'} delivery=${delivery ?? 'none'}`,
      events,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return fail(`threw: ${errorMessage(err)}`);
  } finally {
    try {
      stream?.close();
    } catch {
      // A close failure must not replace the scenario result.
    }
  }
}

export async function runQueueWhileBusy(
  args: LifecycleArgs,
  env: ScenarioEnvironment
): Promise<LifecycleResult> {
  return queueWhileBusyBody(args, env);
}

export async function runQueueRapidFireNoGate(
  args: LifecycleArgs,
  env: ScenarioEnvironment
): Promise<LifecycleResult> {
  return queueRapidFireBody(args, env);
}

export async function runQueueOverflow(
  args: LifecycleArgs,
  env: ScenarioEnvironment
): Promise<LifecycleResult> {
  return queueOverflowBody(args, env);
}

export async function runQueueInterruptClears(
  args: LifecycleArgs,
  env: ScenarioEnvironment
): Promise<LifecycleResult> {
  return queueInterruptClearsBody(args, env);
}

export async function runInterruptMidStream(
  args: LifecycleArgs,
  env: ScenarioEnvironment
): Promise<LifecycleResult> {
  return interruptMidStreamBody(args, env);
}

export const QUEUE_SHARED_SCENARIOS: Record<string, SharedScenario> = {
  'queue-while-busy': {
    name: 'queue-while-busy',
    requires: ['sessionSandbox'],
    defaultConversation: 'gate1',
    defaultTimeoutMs: QUEUE_TIMEOUT_MS,
    run: runQueueWhileBusy,
  },
  'queue-rapid-fire-no-gate': {
    name: 'queue-rapid-fire-no-gate',
    requires: ['sessionSandbox'],
    defaultConversation: '_',
    defaultTimeoutMs: QUEUE_TIMEOUT_MS,
    run: runQueueRapidFireNoGate,
  },
  'queue-overflow': {
    name: 'queue-overflow',
    requires: [],
    defaultConversation: '_',
    defaultTimeoutMs: QUEUE_OVERFLOW_TIMEOUT_MS,
    run: runQueueOverflow,
  },
  'queue-interrupt-clears': {
    name: 'queue-interrupt-clears',
    requires: ['sessionSandbox'],
    defaultConversation: '_',
    defaultTimeoutMs: INTERRUPT_CLEARS_TIMEOUT_MS,
    run: runQueueInterruptClears,
  },
  'interrupt-mid-stream': {
    name: 'interrupt-mid-stream',
    requires: ['sessionSandbox'],
    defaultConversation: '_',
    defaultTimeoutMs: INTERRUPT_MID_STREAM_TIMEOUT_MS,
    run: runInterruptMidStream,
  },
};
