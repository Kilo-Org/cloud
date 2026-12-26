import {
  appendVoiceTranscript,
  applyVoiceRecognitionResult,
  classifyVoiceInputError,
  type VoiceInputFeedback,
  type VoiceTranscriptState,
} from './voice-input-state';
import { type VoiceInputNative, type VoiceInputNativeEvent } from './voice-input-controller';

export type VoiceInputSession = {
  baseDraft: string;
  onDraftChange: (nextDraft: string) => void;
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
  controller: VoiceInputSessionController
): Subscription[] {
  const onStart: (event: VoiceInputNativeEvent['start']) => void = () => {
    const phase = controller.getPhase();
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
    const phase = controller.getPhase();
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
    const phase = controller.getPhase();
    if (phase.kind === 'idle') {
      return;
    }
    phase.session.progressAt = Date.now();
  };

  const onResult: (event: VoiceInputNativeEvent['result']) => void = event => {
    const phase = controller.getPhase();
    if (phase.kind === 'idle' || !hasStarted(phase) || isAborting(phase)) {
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
    current.transcriptState = applyVoiceRecognitionResult(current.transcriptState, {
      isFinal: event.isFinal,
      transcript,
    });
    const nextDraft = appendVoiceTranscript(current.baseDraft, current.transcriptState.transcript);
    current.onDraftChange(nextDraft);
    if (event.isFinal) {
      current.progressAt = Date.now();
    }
  };

  const onNomatch: (event: VoiceInputNativeEvent['nomatch']) => void = () => {
    const phase = controller.getPhase();
    if (phase.kind === 'idle' || !hasStarted(phase) || isAborting(phase) || phase.failed) {
      return;
    }
    controller.setPhase(withFailedPhase(phase));
    controller.reportFeedback(classifyVoiceInputError('no-speech'), phase.session.onFeedback);
  };

  const onError: (event: VoiceInputNativeEvent['error']) => void = event => {
    const phase = controller.getPhase();
    if (phase.kind === 'idle') {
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
    const phase = controller.getPhase();
    if (phase.kind === 'idle') {
      return;
    }
    controller.terminalize(phase.session, phase.failed);
  };

  return [
    native.addListener('start', onStart),
    native.addListener('transcribing', onTranscribing),
    native.addListener('progress', onProgress),
    native.addListener('result', onResult),
    native.addListener('nomatch', onNomatch),
    native.addListener('error', onError),
    native.addListener('end', onEnd),
  ];
}
