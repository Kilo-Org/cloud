/**
 * How long a call keeps its Document pauses armed after the tool answered: the bounded wait that lets a response
 * which arrives a few milliseconds after a click still fail the attachment before the file lands.
 */

/**
 * How long a call keeps its Document pauses armed after the tool answered. A link click's attachment response arrives
 * a few milliseconds after the click returns — measured at 9 ms on real Chrome — so a guard that disarmed with the
 * call would continue the response nobody had answered yet and the file would land.
 */
export const INTERCEPT_WAIT_MS = 1500;

/** How long one settle poll waits before reading the tab again. */
export const INTERCEPT_POLL_MS = 10;

/**
 * How long a call with no Document yet keeps its response pauses armed after the tool answered: a link click's
 * Document request is recorded after the tool returns, and a loaded machine can take longer than one poll.
 */
export const INTERCEPT_START_GRACE_MS = 100;

/**
 * How a call's own Document read, for the settle that decides whether its pause stays armed: the Documents the tab
 * started during the call, and which of them the interceptor has already answered.
 */
export interface InterceptWaitReading {
  /** The request ids the interceptor has already answered. */
  readonly answeredIds: ReadonlySet<string>;
  /** The Documents this call started: the only responses the interceptor could still fail for it. */
  readonly documents: readonly { readonly requestId: string }[];
  readonly now: number;
}

/** What the interceptor's settle is waiting for, as one state rather than a pair of flags. */
export type InterceptWaitState =
  /**
   * The settle has just begun: with no unanswered Document, it holds this state only while
   * `reading.now < since + INTERCEPT_START_GRACE_MS`, then keeps the tab `armed`.
   */
  | { readonly kind: 'entered'; readonly since: number }
  /**
   * A Document this call started has no answer yet: the pause stays armed until the interceptor answers it or
   * `deadline` passes. The response that becomes a file is one of these, and its pause arrives after the tool returned.
   */
  | { readonly deadline: number; readonly kind: 'owed' }
  /** The call's bounded wait is over: the call stops blocking, while the tab's interception stays armed. */
  | { readonly kind: 'armed' };

/** One step of the settle: whether the pause stays armed, and the state it waits in. */
export interface InterceptWaitStep {
  readonly state: InterceptWaitState;
  readonly step: 'hold' | 'keep_armed';
}

/**
 * Short bounds for a test that runs on real timers: production leaves them unset and pays the constants above.
 */
export interface InterceptWaitBounds {
  readonly startGraceMs?: number;
  readonly waitMs?: number;
}

/**
 * The sign is a Document the call started that the interceptor has not answered yet. A plain click's `element.click()`
 * starts none — nothing on the fixture page is an attachment — so such a call releases after the start grace. A link
 * click on an attachment starts one, and its pause arrives a few milliseconds later; releasing there would answer it
 * with `continueResponse` and let the file land.
 */
export const interceptWait = (
  state: InterceptWaitState,
  reading: InterceptWaitReading,
  bounds: InterceptWaitBounds = {}
): InterceptWaitStep => {
  const waitMs = bounds.waitMs ?? INTERCEPT_WAIT_MS;
  const startGraceMs = bounds.startGraceMs ?? INTERCEPT_START_GRACE_MS;

  if (state.kind === 'armed') {
    return { state, step: 'keep_armed' };
  }

  if (reading.documents.some(document => !reading.answeredIds.has(document.requestId))) {
    // The bound runs from the settle's own entry, never from this poll: a call that keeps seeing its Document
    // Unanswered must still stop blocking inside {@link INTERCEPT_WAIT_MS}, but the tab's interception stays armed.
    const deadline = state.kind === 'owed' ? state.deadline : reading.now + waitMs;

    return reading.now < deadline
      ? { state: { deadline, kind: 'owed' }, step: 'hold' }
      : { state: { kind: 'armed' }, step: 'keep_armed' };
  }

  // The call's own navigation request can be recorded after the tool answered, so hold for the start grace.
  if (state.kind === 'entered' && reading.now < state.since + startGraceMs) {
    return { state, step: 'hold' };
  }

  return { state: { kind: 'armed' }, step: 'keep_armed' };
};
