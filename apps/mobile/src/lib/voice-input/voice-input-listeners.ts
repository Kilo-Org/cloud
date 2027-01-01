import {
  applyVoiceRecognitionResult,
  classifyVoiceInputError,
  type VoiceInputFeedback,
  type VoiceTranscriptState,
} from './voice-input-state';
import { type VoiceInputNative, type VoiceInputNativeEvent } from './voice-input-controller';
import { type VoiceInputEngineName } from './voice-input-engine-mode';

export type VoiceInputSession = {
  /** The engine pinned for this session's whole lifecycle. */
  engine: VoiceInputEngineName;
  /** This session's engine listeners, removed on every terminal path. */
  subscriptions: { remove(): void }[];
  /** Emits the cumulative session transcript for each non-empty result. */
  onDraftChange: (transcript: string) => void;
  onFeedback: (feedback: VoiceInputFeedback) => void;
  owner: string;
  /**
   * When this session last advanced: it started, produced a final transcript,
   * or finished one queued unit of work. The bounded terminal wait measures
   * its silence from here, so a slow drain that keeps delivering is not cut
   * short.
   */
  progressAt: number;
  terminalPromise: Promise<boolean>;
  terminalResolve: (ok: boolean) => void;
  transcriptState: VoiceTranscriptState;
};

/**
 * The one authoritative lifecycle phase of the controller. Ownership and
 * status are derived from it instead of being stored separately, so an active
 * phase always carries its owning session and `idle` always means no session.
 */
export type VoiceInputPhase =
  | { kind: 'idle' }
  | { kind: 'starting'; session: VoiceInputSession; failed: boolean }
  | { kind: 'listening'; session: VoiceInputSession; failed: boolean }
  | { kind: 'transcribing'; session: VoiceInputSession; failed: boolean }
  | {
      kind: 'stopping';
      session: VoiceInputSession;
      failed: boolean;
      /**
       * A recognizer can report `start` after `stop()` was requested. The
       * stopping phase records that fact without leaving `stopping`, so a
       * legitimate stop while the recognizer was still preparing can later
       * report `transcribing`.
       */
      started: boolean;
      cancellation: 'stop' | 'abort';
    };

export type VoiceInputActivePhase = Exclude<VoiceInputPhase, { kind: 'idle' }>;

export type VoiceInputSessionController = {
  getPhase(): VoiceInputPhase;
  setPhase(phase: VoiceInputPhase): void;
  reportFeedback(
    feedback: VoiceInputFeedback,
    onFeedback: (feedback: VoiceInputFeedback) => void
  ): void;
  terminalize(session: VoiceInputSession, failed: boolean): void;
};

type Subscription = { remove(): void };

type PendingInterim = {
  transcript: string;
  cancel: () => void;
};

/**
 * Fallback frame budget when `requestAnimationFrame` is unavailable (for
 * example in node tests). Keeps coalescing bounded without dropping the draft.
 */
const INTERIM_FRAME_FALLBACK_MS = 16;

/** Whether this phase has observed its own `start`, so transcripts can belong to it. */
function hasStarted(phase: VoiceInputActivePhase): boolean {
  if (phase.kind === 'starting') {
    return false;
  }
  if (phase.kind === 'stopping') {
    return phase.started;
  }
  return true;
}

/** An abort suppresses results, transcribing progress, nomatch, and expected abort errors. */
function isAborting(phase: VoiceInputActivePhase): boolean {
  return phase.kind === 'stopping' && phase.cancellation === 'abort';
}

/** Mark the active phase as failed without changing its lifecycle kind. */
export function withFailedPhase(phase: VoiceInputActivePhase): VoiceInputPhase {
  return { ...phase, failed: true };
}

export function installVoiceInputListeners(
  native: VoiceInputNative,
  controller: VoiceInputSessionController,
  installedSession: VoiceInputSession
): Subscription[] {
  const pendingInterims = new Map<VoiceInputSession, PendingInterim>();
  const lastTranscripts = new WeakMap<VoiceInputSession, string>();

  /** Only events for the session that installed these listeners are honoured. */
  const ownPhase = (): VoiceInputActivePhase | null => {
    const phase = controller.getPhase();
    if (phase.kind === 'idle' || phase.session !== installedSession) {
      return null;
    }
    return phase;
  };

  const dropPendingInterim = (session: VoiceInputSession): void => {
    const pending = pendingInterims.get(session);
    if (!pending) {
      return;
    }
    pendingInterims.delete(session);
    pending.cancel();
  };

  const cancelAllPendingInterims = (): void => {
    for (const pending of pendingInterims.values()) {
      pending.cancel();
    }
    pendingInterims.clear();
  };

  const flushPendingInterim = (session: VoiceInputSession): void => {
    const pending = pendingInterims.get(session);
    if (!pending) {
      return;
    }
    pendingInterims.delete(session);
    const phase = controller.getPhase();
    if (phase.kind === 'idle' || phase.session !== session || isAborting(phase)) {
      return;
    }
    if (pending.transcript === session.transcriptState.interim) {
      return;
    }
    session.transcriptState = applyVoiceRecognitionResult(session.transcriptState, {
      isFinal: false,
      transcript: pending.transcript,
    });
    const nextTranscript = session.transcriptState.transcript;
    if (nextTranscript === (lastTranscripts.get(session) ?? '')) {
      return;
    }
    lastTranscripts.set(session, nextTranscript);
    session.onDraftChange(nextTranscript);
  };

  const schedulePendingInterim = (session: VoiceInputSession, transcript: string): void => {
    const entry: PendingInterim = {
      transcript,
      cancel: () => undefined,
    };
    const flushEntry = (): void => {
      if (pendingInterims.get(session) !== entry) {
        return;
      }
      flushPendingInterim(session);
    };
    pendingInterims.set(session, entry);
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- environment probe: node tests may not define requestAnimationFrame
    if (typeof requestAnimationFrame === 'function') {
      const frameId = requestAnimationFrame(flushEntry);
      entry.cancel = () => {
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- cancelAnimationFrame ships with requestAnimationFrame
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(frameId);
        }
      };
      return;
    }
    const timerId = setTimeout(flushEntry, INTERIM_FRAME_FALLBACK_MS);
    entry.cancel = () => {
      clearTimeout(timerId);
    };
  };

  const onStart: (event: VoiceInputNativeEvent['start']) => void = () => {
    const phase = ownPhase();
    if (!phase) {
      return;
    }
    if (phase.kind === 'starting') {
      controller.setPhase({
        kind: 'listening',
        session: phase.session,
        failed: phase.failed,
      });
      return;
    }
    if (phase.kind === 'stopping' && phase.cancellation === 'stop' && !phase.started) {
      controller.setPhase({
        kind: 'stopping',
        session: phase.session,
        failed: phase.failed,
        started: true,
        cancellation: phase.cancellation,
      });
    }
  };

  const onTranscribing: (event: VoiceInputNativeEvent['transcribing']) => void = () => {
    const phase = ownPhase();
    if (!phase) {
      return;
    }
    if (phase.kind === 'listening') {
      controller.setPhase({
        kind: 'transcribing',
        session: phase.session,
        failed: phase.failed,
      });
      return;
    }
    if (phase.kind === 'stopping' && phase.cancellation === 'stop' && phase.started) {
      controller.setPhase({
        kind: 'transcribing',
        session: phase.session,
        failed: phase.failed,
      });
    }
  };

  const onProgress: (event: VoiceInputNativeEvent['progress']) => void = () => {
    const phase = ownPhase();
    if (!phase) {
      return;
    }
    phase.session.progressAt = Date.now();
  };

  const onResult: (event: VoiceInputNativeEvent['result']) => void = event => {
    const phase = ownPhase();
    if (!phase) {
      return;
    }
    if (isAborting(phase)) {
      dropPendingInterim(phase.session);
      return;
    }
    if (!hasStarted(phase)) {
      return;
    }
    const current = phase.session;
    const first = event.results[0];
    if (!first) {
      return;
    }
    const transcript = first.transcript;
    if (transcript.length === 0) {
      return;
    }
    if (event.isFinal) {
      dropPendingInterim(current);
      current.transcriptState = applyVoiceRecognitionResult(current.transcriptState, {
        isFinal: true,
        transcript,
      });
      const nextTranscript = current.transcriptState.transcript;
      lastTranscripts.set(current, nextTranscript);
      current.onDraftChange(nextTranscript);
      current.progressAt = Date.now();
      return;
    }
    const normalized = transcript.trim();
    const pending = pendingInterims.get(current);
    const effectiveInterim = pending ? pending.transcript : current.transcriptState.interim;
    if (normalized === effectiveInterim) {
      return;
    }
    if (pending) {
      pending.transcript = normalized;
      return;
    }
    schedulePendingInterim(current, normalized);
  };

  const onNomatch: (event: VoiceInputNativeEvent['nomatch']) => void = () => {
    const phase = ownPhase();
    if (!phase || !hasStarted(phase) || isAborting(phase) || phase.failed) {
      return;
    }
    controller.setPhase(withFailedPhase(phase));
    controller.reportFeedback(classifyVoiceInputError('no-speech'), phase.session.onFeedback);
  };

  const onError: (event: VoiceInputNativeEvent['error']) => void = event => {
    const phase = ownPhase();
    if (!phase) {
      return;
    }
    if (isAborting(phase) && event.error === 'aborted') {
      return;
    }
    if (phase.failed) {
      return;
    }
    controller.setPhase(withFailedPhase(phase));
    controller.reportFeedback(classifyVoiceInputError(event.error), phase.session.onFeedback);
  };

  const onEnd: (event: VoiceInputNativeEvent['end']) => void = () => {
    const phase = ownPhase();
    if (!phase) {
      return;
    }
    if (isAborting(phase)) {
      dropPendingInterim(phase.session);
    } else {
      flushPendingInterim(phase.session);
    }
    controller.terminalize(phase.session, phase.failed);
  };

  const listen = <K extends keyof VoiceInputNativeEvent>(
    event: K,
    listener: (event: VoiceInputNativeEvent[K]) => void
  ): Subscription => {
    const subscription = native.addListener(event, listener);
    return {
      remove: () => {
        cancelAllPendingInterims();
        subscription.remove();
      },
    };
  };

  return [
    listen('start', onStart),
    listen('transcribing', onTranscribing),
    listen('progress', onProgress),
    listen('result', onResult),
    listen('nomatch', onNomatch),
    listen('error', onError),
    listen('end', onEnd),
  ];
}
