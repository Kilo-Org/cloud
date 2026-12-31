/* eslint-disable max-lines -- the controller owns the full start/stop/abort lifecycle and session state machine. */
import { type ExpoSpeechRecognitionResultEvent } from 'expo-speech-recognition';

import { type VoiceInputEngineName } from './voice-input-engine-mode';
import {
  classifyVoiceInputError,
  createVoiceTranscriptState,
  type VoiceInputAvailability,
  type VoiceInputFeedback,
  type VoiceInputStatus,
} from './voice-input-state';
import {
  installVoiceInputListeners,
  type VoiceInputActivePhase,
  type VoiceInputPhase,
  type VoiceInputSession,
  type VoiceInputSessionController,
  withFailedPhase,
} from './voice-input-listeners';
import {
  acquirePermission,
  createTerminal,
  createVoiceInputStartQueue,
  isDisposed,
  isPendingStartCancelled,
  type Lifecycle,
  type PendingVoiceInputStart,
  waitForTerminalOutcome,
} from './voice-input-controller-helpers';

export type VoiceInputNativeEvent = {
  start: null;
  /** Emitted when the recording stopped and the upload/processing phase began. */
  transcribing: null;
  /**
   * Emitted when the session advanced its pending work without reporting a
   * transcript: the gateway engine sends it once per finished segment upload,
   * an empty segment included. The bounded terminal wait measures its silence
   * from here, so a queue that keeps draining is never cut short.
   */
  progress: null;
  result: ExpoSpeechRecognitionResultEvent;
  nomatch: null;
  error: { code?: number; error: string; message: string };
  end: null;
};

export type VoiceInputNativePermission = {
  granted: boolean;
  canAskAgain: boolean;
  restricted?: boolean;
};

export type VoiceInputNativeStartOptions = {
  continuous: boolean;
  interimResults: true;
  lang: string;
  maxAlternatives: 1;
  requiresOnDeviceRecognition: boolean;
};

export type VoiceInputNative = {
  addListener<K extends keyof VoiceInputNativeEvent>(
    event: K,
    listener: (event: VoiceInputNativeEvent[K]) => void
  ): { remove(): void };
  getPermissions(): Promise<VoiceInputNativePermission>;
  requestPermissions(): Promise<VoiceInputNativePermission>;
  isRecognitionAvailable(): boolean;
  supportsContinuousRecognition(): boolean;
  supportsOnDevice(): boolean;
  start(options: VoiceInputNativeStartOptions): void;
  stop(): void;
  abort(): void;
};

export type VoiceInputControllerSnapshot = {
  availability: VoiceInputAvailability;
  owner: string | null;
  status: VoiceInputStatus;
};

export type VoiceInputStartOptions = {
  languageTag: string;
  /** Pin the attempt to one engine; omitted means resolve the live preference once. */
  engine?: VoiceInputEngineName;
  /** Receives the cumulative session transcript for each non-empty result. */
  onDraftChange: (transcript: string) => void;
  onFeedback: (feedback: VoiceInputFeedback) => void;
  owner: string;
  requiresOnDeviceRecognition: boolean;
};

/**
 * Bound on how long `stop`, `abort` and the next `start` wait for a session
 * without progress. A healthy session settles in well under a second, and the
 * gateway engine drains one queued segment per request, so the wait measures
 * silence rather than elapsed time: every finished segment pushes the deadline
 * out, and a bridge that stops answering releases the caller after this much
 * no progress. Two transcription request timeouts
 * (`TRANSCRIPTION_REQUEST_TIMEOUT_MS`) is the longest a healthy request can
 * take without reporting anything.
 */
const VOICE_INPUT_TERMINAL_TIMEOUT_MS = 60_000;

export function createVoiceInputController(
  enginesOrNative: Record<VoiceInputEngineName, VoiceInputNative> | VoiceInputNative,
  getEngineArg?: () => VoiceInputEngineName
) {
  const engines: Record<VoiceInputEngineName, VoiceInputNative> =
    'os' in enginesOrNative && 'gateway' in enginesOrNative
      ? (enginesOrNative as Record<VoiceInputEngineName, VoiceInputNative>)
      : {
          os: enginesOrNative as VoiceInputNative,
          gateway: enginesOrNative as VoiceInputNative,
        };
  const getEngine = getEngineArg ?? ((): VoiceInputEngineName => 'os');
  let availability: VoiceInputAvailability = engines[getEngine()].isRecognitionAvailable()
    ? 'available'
    : 'unavailable';
  let phase: VoiceInputPhase = { kind: 'idle' };
  const subscribers = new Set<(snapshot: VoiceInputControllerSnapshot) => void>();
  const startQueue = createVoiceInputStartQueue();
  const lifecycle: Lifecycle = { disposed: false };

  let snapshot: VoiceInputControllerSnapshot = { availability, owner: null, status: 'idle' };

  const projectSnapshot = (): VoiceInputControllerSnapshot => {
    if (phase.kind === 'idle') {
      return { availability, owner: null, status: 'idle' };
    }
    return { availability, owner: phase.session.owner, status: phase.kind };
  };

  const notify = (): void => {
    const next = projectSnapshot();
    if (
      next.availability === snapshot.availability &&
      next.owner === snapshot.owner &&
      next.status === snapshot.status
    ) {
      return;
    }
    snapshot = next;
    for (const subscriber of subscribers) {
      subscriber(snapshot);
    }
  };

  const setPhase = (next: VoiceInputPhase): void => {
    phase = next;
    notify();
  };

  const isActiveStarted = (active: VoiceInputActivePhase): boolean =>
    active.kind === 'stopping' ? active.started : active.kind !== 'starting';

  /**
   * Recompute `availability` from the current native binding and notify on
   * change. The initial value is captured once at construction, so a change
   * of the native binding's answer (e.g. gateway transcription mode toggled
   * on for a device whose OS recognizer is unavailable) is invisible until
   * this runs.
   */
  const refreshAvailability = (engine?: VoiceInputEngineName): void => {
    const next: VoiceInputAvailability = engines[engine ?? getEngine()].isRecognitionAvailable()
      ? 'available'
      : 'unavailable';
    if (next !== availability) {
      availability = next;
      notify();
    }
  };

  const reportFeedback = (
    feedback: VoiceInputFeedback,
    onFeedback: (feedback: VoiceInputFeedback) => void
  ): void => {
    if (feedback.availability === 'unavailable' && availability !== 'unavailable') {
      availability = 'unavailable';
      notify();
    }
    onFeedback(feedback);
  };

  const markFailed = (current: VoiceInputSession): void => {
    if (phase.kind === 'idle' || phase.session !== current || phase.failed) {
      return;
    }
    phase = withFailedPhase(phase);
  };

  const reportClientAndTerminalize = (current: VoiceInputSession): void => {
    markFailed(current);
    reportFeedback(classifyVoiceInputError('client'), current.onFeedback);
    terminalize(current, true);
  };

  const removeSessionSubscriptions = (current: VoiceInputSession): void => {
    for (const subscription of current.subscriptions) {
      subscription.remove();
    }
    current.subscriptions = [];
  };

  const terminalize = (current: VoiceInputSession, failed: boolean): void => {
    removeSessionSubscriptions(current);
    if (phase.kind === 'idle' || phase.session !== current) {
      return;
    }
    phase = { kind: 'idle' };
    current.terminalResolve(!failed);
    notify();
  };

  const sessionController: VoiceInputSessionController = {
    getPhase: () => phase,
    setPhase,
    reportFeedback,
    terminalize,
  };

  const abortActive = (current: VoiceInputSession): void => {
    if (phase.kind === 'idle' || phase.session !== current) {
      return;
    }
    setPhase({
      kind: 'stopping',
      session: current,
      failed: phase.failed,
      started: isActiveStarted(phase),
      cancellation: 'abort',
    });
    try {
      engines[current.engine].abort();
    } catch {
      reportClientAndTerminalize(current);
    }
  };

  /**
   * Abandon a session whose terminal `end` never arrived within the bound. The
   * mic and any in-flight upload are released, the session settles, and the
   * caller learns the stop did not complete normally. `report` tells the user
   * why: a failed stop keeps their words unsent, while a requested cancel is
   * silent by contract.
   */
  const releaseStalledSession = (current: VoiceInputSession, report: boolean): void => {
    if (report) {
      markFailed(current);
      reportFeedback(classifyVoiceInputError('client'), current.onFeedback);
    }
    try {
      engines[current.engine].abort();
    } catch {
      // Best-effort: releasing the recognizer must not stop the release below.
    }
    terminalize(current, true);
  };

  const serializeOwnership = async (): Promise<boolean> => {
    const previous = phase.kind === 'idle' ? null : phase.session;
    if (!previous) {
      return true;
    }
    abortActive(previous);
    const outcome = await waitForTerminalOutcome(previous, VOICE_INPUT_TERMINAL_TIMEOUT_MS);
    if (outcome.kind === 'timeout') {
      // The previous session's bridge is not answering; start anyway.
      releaseStalledSession(previous, false);
    }
    return !isDisposed(lifecycle);
  };

  const runStart = async (
    options: VoiceInputStartOptions,
    request: PendingVoiceInputStart
  ): Promise<boolean> => {
    if (isDisposed(lifecycle)) {
      return false;
    }
    const engineName = options.engine ?? getEngine();
    const engine = engines[engineName];
    if (!engine.isRecognitionAvailable()) {
      reportFeedback(classifyVoiceInputError('service-not-allowed'), options.onFeedback);
      return false;
    }
    if (!(await serializeOwnership()) || isPendingStartCancelled(request)) {
      return false;
    }
    const permission = await acquirePermission(engine);
    if (isDisposed(lifecycle) || isPendingStartCancelled(request)) {
      return false;
    }
    if (permission.kind === 'client-error') {
      reportFeedback(classifyVoiceInputError('client'), options.onFeedback);
      return false;
    }
    if (permission.kind === 'feedback') {
      reportFeedback(permission.feedback, options.onFeedback);
      return false;
    }
    if (isDisposed(lifecycle) || isPendingStartCancelled(request)) {
      return false;
    }
    const terminal = createTerminal();
    const next: VoiceInputSession = {
      engine: engineName,
      subscriptions: [],
      onDraftChange: options.onDraftChange,
      onFeedback: options.onFeedback,
      owner: options.owner,
      progressAt: Date.now(),
      terminalPromise: terminal.promise,
      terminalResolve: terminal.resolve,
      transcriptState: createVoiceTranscriptState(),
    };
    setPhase({ kind: 'starting', session: next, failed: false });
    next.subscriptions = installVoiceInputListeners(engine, sessionController, next);

    try {
      engine.start({
        continuous: engine.supportsContinuousRecognition(),
        interimResults: true,
        lang: options.languageTag,
        maxAlternatives: 1,
        requiresOnDeviceRecognition: options.requiresOnDeviceRecognition,
      });
    } catch {
      reportClientAndTerminalize(next);
      return false;
    }

    return true;
  };

  const start = async ({
    owner: startOwner,
    ...options
  }: VoiceInputStartOptions): Promise<boolean> => {
    const request: PendingVoiceInputStart = { cancelled: false, owner: startOwner };
    const result = await startQueue.run(request, async current => {
      const started = await runStart({ ...options, owner: startOwner }, current);
      return started;
    });
    return result;
  };

  const stop = async (ownerArg: string): Promise<boolean> => {
    startQueue.cancel(ownerArg);
    if (phase.kind === 'idle') {
      return true;
    }
    const current = phase.session;
    if (current.owner !== ownerArg) {
      return true;
    }
    const started = isActiveStarted(phase);
    // An abort remains sticky: a follow-up stop must keep suppressing in-flight
    // results, progress, and expected abort errors.
    const cancellation =
      phase.kind === 'stopping' && phase.cancellation === 'abort' ? 'abort' : 'stop';
    setPhase({
      kind: 'stopping',
      session: current,
      failed: phase.failed,
      started,
      cancellation,
    });
    try {
      engines[current.engine].stop();
    } catch {
      const failedPhase = sessionController.getPhase();
      if (failedPhase.kind !== 'idle' && failedPhase.session === current) {
        setPhase({
          kind: 'stopping',
          session: current,
          failed: true,
          started: isActiveStarted(failedPhase),
          cancellation: 'abort',
        });
      }
      reportFeedback(classifyVoiceInputError('client'), current.onFeedback);
      try {
        engines[current.engine].abort();
      } catch {
        // abort may also throw; terminalize below
      }
      terminalize(current, true);
      return false;
    }
    const outcome = await waitForTerminalOutcome(current, VOICE_INPUT_TERMINAL_TIMEOUT_MS);
    if (outcome.kind === 'timeout') {
      // The recorder stopped but the recognizer never reported the final
      // transcript: settle anyway so the compose send lock is released.
      releaseStalledSession(current, true);
      return false;
    }
    return outcome.ok;
  };

  const abort = async (ownerArg?: string): Promise<boolean> => {
    startQueue.cancel(ownerArg);
    if (phase.kind === 'idle') {
      return true;
    }
    const current = phase.session;
    if (ownerArg !== undefined && current.owner !== ownerArg) {
      return true;
    }
    setPhase({
      kind: 'stopping',
      session: current,
      failed: phase.failed,
      started: isActiveStarted(phase),
      cancellation: 'abort',
    });
    try {
      engines[current.engine].abort();
    } catch {
      terminalize(current, true);
      return false;
    }
    const outcome = await waitForTerminalOutcome(current, VOICE_INPUT_TERMINAL_TIMEOUT_MS);
    if (outcome.kind === 'timeout') {
      // A cancel is silent by contract; it only has to free the caller.
      releaseStalledSession(current, false);
      return false;
    }
    return outcome.ok;
  };

  const dispose = (): void => {
    if (isDisposed(lifecycle)) {
      return;
    }
    lifecycle.disposed = true;
    startQueue.cancel();
    if (phase.kind !== 'idle') {
      const current = phase.session;
      phase = {
        kind: 'stopping',
        session: current,
        failed: phase.failed,
        started: isActiveStarted(phase),
        cancellation: 'abort',
      };
      try {
        engines[current.engine].abort();
      } catch {
        // abort may throw; force terminalize below
      }
      terminalize(current, true);
    }
    subscribers.clear();
  };

  const subscribe = (listener: (snapshot: VoiceInputControllerSnapshot) => void): (() => void) => {
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
    };
  };

  return {
    abort,
    dispose,
    getSnapshot: () => snapshot,
    refreshAvailability,
    start,
    stop,
    subscribe,
    supportsOnDevice: (engine?: VoiceInputEngineName) =>
      engines[engine ?? getEngine()].supportsOnDevice(),
  };
}
