import {
  assistantTextReportsNoActionableOutput,
  assistantTextReportsOutputLimit,
  classifyBitbucketPublicationToolPart,
  classifyGitLabPublicationToolPart,
  classifyPublicationToolPart,
  decidePublicationRecovery,
  isVerifiedPublicationSignal,
  messageInfoReportsAssistantError,
  observeBitbucketSummaryWrite,
  observesPublicationToolCall,
  publicationSignalClass,
  summaryWriteErrorClass,
  summaryWriteStopSignal,
  type BitbucketSummaryWriteAttempt,
  type PublicationRecoveryDecision,
  type PublicationRecoverySignal,
} from '../publication-recovery.js';
import type { BitbucketReviewTarget } from '../../../src/shared/bitbucket-review-target.js';
import type { GitHubReviewTarget } from '../../../src/shared/github-review-target.js';
import type {
  CodeReviewPublicationResult,
  ControlPlaneReviewPublicationTarget,
  GitLabReviewRecoveryWarning,
  ReviewPublicationSummaryWrite,
  ReviewPublicationSummaryWriteErrorClass,
} from '../../../src/shared/control-plane-protocol.js';
import type { ActivityMessage, HarnessActivity } from './harness-activity.js';

export const REVIEW_PUBLICATION_RECOVERY_SUBMIT_TIMEOUT_MS = 15_000;

export function createReviewPublication(input: {
  target?: GitHubReviewTarget;
  /** The trusted GitLab publication target; only a GitLab code review carries it. */
  reviewPublicationTarget?: ControlPlaneReviewPublicationTarget;
  /**
   * The trusted Bitbucket review target, read from the released credential
   * repository. The provider CLI enforces the same value on every write.
   */
  bitbucketReviewTarget?: BitbucketReviewTarget;
  submit: (signal: AbortSignal) => Promise<void>;
  abortAndResume: () => void;
  warn: (
    message: string,
    recoveryReason?: GitLabReviewRecoveryWarning,
    summaryWrite?: ReviewPublicationSummaryWrite,
    summaryWriteErrorClass?: ReviewPublicationSummaryWriteErrorClass
  ) => void;
  /** Emits the countable GitHub publication decision; unused without a GitHub target. */
  report: (result: CodeReviewPublicationResult) => void;
  /** V2 completion must also confirm the recovery submission's response and drain. */
  awaitSubmissionResponse?: boolean;
  scheduler: {
    setTimeout: (handler: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  };
}) {
  const gitlabTarget = input.reviewPublicationTarget;
  const bitbucketTarget = input.bitbucketReviewTarget;
  /** A provider that posts its own summary, so the wrapper can classify the write itself. */
  const directTarget = gitlabTarget !== undefined || bitbucketTarget !== undefined;
  let state: 'unused' | 'submitted' | 'running' | 'spent' | 'abandoned' = 'unused';
  /** A newer accepted prompt owns the turn, so a recovery failure no longer settles it. */
  let recoverySuperseded = false;
  let signal: PublicationRecoverySignal | null = null;
  let failure: unknown;
  let unverifiedWarned = false;
  let reported: CodeReviewPublicationResult | undefined;
  /** The publish tool was seen in any status; only then can a null signal mean a failed call. */
  let observedCall = false;
  /** The last Bitbucket summary write the turn ran, whatever its outcome. */
  let bitbucketSummaryWrite: BitbucketSummaryWriteAttempt | null = null;
  /** The event feed was interrupted, so a hidden publish call cannot be ruled out. */
  let incompleteObservation = false;
  let assistantMessage: { id: string; created?: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = new AbortController();
  const texts = new Map<
    string,
    { text: string; noActionableOutput: boolean; outputLimit: boolean }
  >();
  let noActionableOutputParts = 0;
  let outputLimitParts = 0;
  /** The notice already recorded a failure for this message; later text cannot change it. */
  let outputLimitReached = false;
  const messages = new Map<string, { role: ActivityMessage['role']; created?: number }>();

  /**
   * Replaces one bounded text window and updates fragment flags only for the
   * changed part and any evicted oldest part.
   */
  function setText(partId: string, text: string) {
    const previous = texts.get(partId);
    if (previous !== undefined) {
      if (previous.noActionableOutput) noActionableOutputParts--;
      if (previous.outputLimit) outputLimitParts--;
    }
    const next = {
      text,
      noActionableOutput: assistantTextReportsNoActionableOutput(text),
      outputLimit: assistantTextReportsOutputLimit(text),
    };
    texts.set(partId, next);
    if (next.noActionableOutput) noActionableOutputParts++;
    if (next.outputLimit) outputLimitParts++;
    if (texts.size > 32) {
      const oldest = texts.keys().next();
      if (!oldest.done) {
        const evicted = texts.get(oldest.value);
        if (evicted?.noActionableOutput) noActionableOutputParts--;
        if (evicted?.outputLimit) outputLimitParts--;
        texts.delete(oldest.value);
      }
    }
  }

  function clearTimer() {
    if (timer !== undefined) input.scheduler.clearTimeout(timer);
    timer = undefined;
  }

  /**
   * Reports one GitHub publication decision. Only a route with a trusted GitHub
   * target reports: a review without one has no publish tool, and its outcome is
   * already classified by the completion callback's publication event. A repeated
   * decision for the same signal is reported once.
   */
  function reportDecision(decision: PublicationRecoveryDecision) {
    if (input.target === undefined) return;
    const classified = publicationSignalClass(signal, observedCall, incompleteObservation);
    const result: CodeReviewPublicationResult =
      classified.signal === 'error'
        ? {
            signal: 'error',
            errorCode: classified.code,
            recovery: decision === 'prompt' ? 'prompted' : 'sealed',
          }
        : {
            signal: classified.signal,
            recovery: decision === 'prompt' ? 'prompted' : 'sealed',
          };
    if (
      reported !== undefined &&
      reported.signal === result.signal &&
      reported.errorCode === result.errorCode &&
      reported.recovery === result.recovery
    )
      return;
    reported = result;
    input.report(result);
  }

  /**
   * Reports the final sealed result before the turn settles. A failed or
   * cancelled turn can settle without another recovery decision, so this keeps
   * one unambiguous final row after any earlier `prompted` row. It changes no
   * recovery state, prompt or submission.
   */
  function finalizeResult() {
    if (reported?.recovery === 'sealed') return;
    reportDecision('seal');
  }

  /**
   * The Bitbucket summary write stop signal for a review with no verified
   * summary, or undefined when the summary is verified or the review has no
   * Bitbucket target. Telemetry only: it reads the same observation the warning
   * uses and changes no recovery state. A nonzero write always carries its
   * bounded error class.
   */
  function summaryWriteTelemetry():
    | {
        summaryWrite: ReviewPublicationSummaryWrite;
        errorClass?: ReviewPublicationSummaryWriteErrorClass;
      }
    | undefined {
    if (bitbucketTarget === undefined) return undefined;
    if (isVerifiedPublicationSignal(signal)) return undefined;
    const summaryWrite = summaryWriteStopSignal(bitbucketSummaryWrite);
    const errorClass = summaryWriteErrorClass(bitbucketSummaryWrite);
    return errorClass === undefined ? { summaryWrite } : { summaryWrite, errorClass };
  }

  return {
    /** Reports the final sealed result; recovery behavior is unchanged. */
    finalizeResult,
    /** The bounded Bitbucket write telemetry; undefined for a verified summary. */
    summaryWriteTelemetry,
    /**
     * Marks the observation incomplete after an event-feed interruption. A
     * hidden publish call can no longer be ruled out, so telemetry reports
     * `unverified` when no result is known. The recovery signal is untouched.
     */
    observeIncompleteObservation() {
      incompleteObservation = true;
    },
    /** Turn lifecycle events: `session.turn.open` and `session.turn.close`. */
    observe(type: string) {
      if (state === 'abandoned') return;
      if (type === 'session.turn.open' && state === 'submitted') state = 'running';
      if (type === 'session.turn.close' && state === 'running') {
        state = 'spent';
        if (!input.awaitSubmissionResponse) clearTimer();
      }
    },
    observeActivity(activity: HarnessActivity) {
      if (state === 'abandoned') return;
      if (activity.type === 'message') {
        const message = activity.message;
        const created = messages.get(message.id)?.created ?? message.time?.created;
        messages.set(message.id, { role: message.role, created });
        if (messages.size > 128) {
          const oldest = messages.keys().next();
          if (!oldest.done) messages.delete(oldest.value);
        }
        if (message.role === 'assistant') {
          if (message.id !== assistantMessage?.id) {
            if (
              created !== undefined &&
              assistantMessage?.created !== undefined &&
              created < assistantMessage.created
            ) {
              return;
            }
            assistantMessage = { id: message.id, created };
            texts.clear();
            noActionableOutputParts = 0;
            outputLimitParts = 0;
            outputLimitReached = false;
            failure = undefined;
          } else if (assistantMessage.created === undefined) {
            assistantMessage.created = created;
          }
          if (messageInfoReportsAssistantError(message)) failure = message.error;
        }
        return;
      }
      const messageId = activity.type === 'part' ? activity.part.messageId : activity.messageId;
      if (messages.get(messageId)?.role !== 'assistant') return;
      if (activity.type === 'part' && activity.part.tool) {
        if (!directTarget && observesPublicationToolCall(activity.part.tool)) observedCall = true;
        if (bitbucketTarget !== undefined) {
          const write = observeBitbucketSummaryWrite(activity.part.tool, bitbucketTarget);
          if (write !== null) bitbucketSummaryWrite = write;
        }
        if (!isVerifiedPublicationSignal(signal)) {
          const result =
            gitlabTarget !== undefined
              ? classifyGitLabPublicationToolPart(activity.part.tool, gitlabTarget)
              : bitbucketTarget !== undefined
                ? classifyBitbucketPublicationToolPart(activity.part.tool, bitbucketTarget)
                : classifyPublicationToolPart(activity.part.tool);
          if (result) signal = result;
        }
      }
      if (messageId !== assistantMessage?.id) return;
      if (outputLimitReached) return;
      if (activity.type === 'delta') {
        setText(
          activity.partId,
          `${texts.get(activity.partId)?.text ?? ''}${activity.text}`.slice(-8192)
        );
      } else {
        const part = activity.part;
        if (part.kind === 'text' && part.text !== undefined)
          setText(part.id, part.text.slice(-8192));
      }
      if (noActionableOutputParts > 0 && outputLimitParts > 0) {
        failure = { name: 'MessageOutputLengthError' };
        outputLimitReached = true;
      }
    },
    recover(): boolean {
      if (state === 'submitted' || state === 'running') return true;
      const decision = decidePublicationRecovery({
        configured: input.target !== undefined || directTarget,
        turnFailed: failure !== undefined,
        signal,
        budgetUsed: state === 'spent' || state === 'abandoned',
      });
      reportDecision(decision);
      if (decision === 'seal') {
        if (
          directTarget &&
          state === 'spent' &&
          !unverifiedWarned &&
          failure === undefined &&
          signal === null
        ) {
          unverifiedWarned = true;
          const telemetry = summaryWriteTelemetry();
          input.warn(
            'Review summary was not verified as published',
            'unverified',
            telemetry?.summaryWrite,
            telemetry?.errorClass
          );
        }
        return false;
      }
      state = 'submitted';
      timer = input.scheduler.setTimeout(() => {
        state = 'abandoned';
        abort.abort(new Error('Review publication recovery submission timed out'));
        input.warn(
          'Review publication recovery submission timed out',
          directTarget ? 'submission_timeout' : undefined
        );
        input.abortAndResume();
      }, REVIEW_PUBLICATION_RECOVERY_SUBMIT_TIMEOUT_MS);
      void input
        .submit(abort.signal)
        .then(clearTimer)
        .catch(() => {
          if (abort.signal.aborted) return;
          state = 'abandoned';
          clearTimer();
          input.warn(
            'Review publication recovery submission failed',
            directTarget ? 'submission_rejected' : undefined
          );
          input.abortAndResume();
        });
      return true;
    },
    dispose() {
      if (input.awaitSubmissionResponse) state = 'abandoned';
      clearTimer();
      abort.abort();
    },
    /**
     * Ends the recovery prompt's ownership of this turn. A newly accepted prompt
     * runs on the same live turn, so a failure after it must fail the review
     * normally rather than keep the earlier completion. A prompt accepted before
     * any recovery was prompted does not end anything.
     */
    releaseRecoveryOwnership(): void {
      if (state !== 'unused') recoverySuperseded = true;
    },
    /**
     * Whether the current turn is the Bitbucket recovery prompt rather than the
     * review's own turn. The review's turn completed before that prompt was
     * submitted, so its failure must not fail the completed review. `spent` is
     * the recovery turn's own close, which decides before the seal, and
     * `abandoned` is a recovery submission that could not be completed. A newer
     * accepted prompt releases the ownership in memory.
     */
    bitbucketRecoveryOwnsTurn(): boolean {
      return (
        bitbucketTarget !== undefined &&
        !recoverySuperseded &&
        (state === 'submitted' || state === 'running' || state === 'spent' || state === 'abandoned')
      );
    },
    failure: () => failure,
  };
}
