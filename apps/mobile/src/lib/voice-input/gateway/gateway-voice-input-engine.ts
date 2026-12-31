/* eslint-disable max-lines -- one session state machine: start, rotation, upload, stop, abort, and recording cleanup share the session lifecycle. */
import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from 'expo-audio';

import { captureTelemetry } from '../../telemetry/error-sink';
import {
  type VoiceInputNative,
  type VoiceInputNativeEvent,
  type VoiceInputNativePermission,
  type VoiceInputNativeStartOptions,
} from '../voice-input-controller';
import { type GatewayVoiceInputErrorCode } from '../voice-input-state';
import {
  classifyTranscriptionFailure,
  GATEWAY_ERROR_CODES,
  transcribeRecording,
  type TranscribeRecordingInput,
  type TranscribeRecordingResult,
} from './gateway-transcription-client';

type GatewayVoiceInputEngineErrorCode = GatewayVoiceInputErrorCode | 'client' | 'no-speech';

/**
 * How long one recording segment lasts before the engine stops the current
 * recorder and starts a fresh one. The gateway has no streaming endpoint, so
 * "real time" is a sequence of short batch uploads whose final results the
 * controller appends to the live draft while `status` stays `listening`.
 */
const GATEWAY_SEGMENT_DURATION_MS = 3000;

/**
 * Default number of segment uploads allowed in flight at once. Uploads beyond
 * this bound queue and start as soon as a slot frees.
 */
const DEFAULT_MAX_CONCURRENT_UPLOADS = 3;

/**
 * The slice of an expo-audio recorder the engine drives. `AudioModule.AudioRecorder`
 * satisfies it structurally; tests fake it. `release()` detaches the native
 * object — every path that stops owning a recorder must call it exactly once.
 */
export type GatewayRecorder = {
  readonly uri: string | null;
  prepareToRecordAsync(): Promise<void>;
  record(): void;
  stop(): Promise<void>;
  release(): void;
};

export type GatewayVoiceInputEngineDeps = {
  setAudioMode(mode: { allowsRecording: true }): Promise<void>;
  createRecorder(): GatewayRecorder;
  /**
   * The transcription model to use: the stored choice, else the first model
   * the gateway catalogue offers, else null when none can be resolved.
   */
  readModelId(): Promise<{ id: string; name: string } | null>;
  readAuthToken(): Promise<string | null>;
  readOrganizationId(): Promise<string | null>;
  /**
   * Best-effort delete of a recording file once the engine is done with it.
   * `release()` frees the native object, not the file on disk. A failure must
   * never change the session outcome. Declared as a property (not a method) so
   * the engine can hold a detached reference; void-returning is allowed because
   * the modern File API deletes synchronously.
   */
  deleteRecording: (uri: string) => void | Promise<void>;
  /**
   * Defaults to the real gateway client; tests inject a fake. Declared as a
   * property (not a method) so the engine can hold a detached reference.
   */
  upload?: ((input: TranscribeRecordingInput) => Promise<TranscribeRecordingResult>) | undefined;
  /**
   * Length of one recording segment before the engine rotates to a fresh
   * recorder. Defaults to `GATEWAY_SEGMENT_DURATION_MS`; tests shorten it to
   * drive rotations without waiting.
   */
  segmentDurationMs?: number;
  /**
   * Maximum number of segment uploads in flight at once. Defaults to 3; values
   * below 1 are clamped to 1.
   */
  maxConcurrentUploads?: number;
};

type RecorderHandle = {
  released: boolean;
  recorder: GatewayRecorder;
};

/** Session-scoped reads, resolved once before the first segment upload. */
type GatewayCredentials = {
  model: { id: string; name: string };
  authToken: string;
  organizationId: string | null;
};

type SegmentOutcome =
  | { kind: 'result'; text: string }
  | { kind: 'empty' }
  | { kind: 'error'; code: GatewayVoiceInputEngineErrorCode };

type SegmentTask = {
  sequence: number;
  uri: string;
  controller: AbortController | null;
};

type CredentialsResolution =
  | { status: 'ok'; credentials: GatewayCredentials }
  | { status: 'error'; code: GatewayVoiceInputEngineErrorCode }
  | { status: 'aborted' };

type GatewaySession = {
  /** BCP-47 hint carried from `start()` into every segment upload. */
  languageTag: string;
  /** The recorder we currently own, or null once it has been detached. */
  handle: RecorderHandle | null;
  /** Set when `stop()` arrives while the recorder is still preparing. */
  stopRequested: boolean;
  /** Set by `stop()`/`abort()`; a stopped session never rotates again. */
  stopped: boolean;
  /** True once the first recorder has started, i.e. `start` was emitted. */
  recordingStarted: boolean;
  /** Pending rotation timer, or null when none is scheduled. */
  rotationTimer: ReturnType<typeof setTimeout> | null;
  /** True while a rotation stops the old segment and starts the next. */
  rotationInFlight: boolean;
  /** Guards `finalizeStop` so stop/rotation races emit `end` exactly once. */
  finalizing: boolean;
  /** True once any segment produced non-empty text. */
  producedText: boolean;
  /** Guards the single `transcribing` transition across stop/rotation races. */
  transcribingEmitted: boolean;
  /** Per-session bound on concurrent segment uploads. */
  maxConcurrentUploads: number;
  /** Segment uploads waiting for a free concurrency slot, in recording order. */
  uploadQueue: SegmentTask[];
  /** Segment uploads currently in flight, keyed by recording sequence. */
  activeUploads: Map<number, SegmentTask>;
  /** Completed outcomes awaiting ordered emission, keyed by sequence. */
  outcomes: Map<number, SegmentOutcome>;
  /** Next recording sequence assigned at enqueue time. */
  nextEnqueueSequence: number;
  /** Next recording sequence whose outcome has not been emitted yet. */
  nextEmitSequence: number;
  /** Earliest segment sequence that failed; later segments are discarded. */
  failedSequence: number | null;
  /** Session-scoped credential resolution shared by concurrent uploads. */
  credentialsPromise: Promise<CredentialsResolution> | null;
  /** Resolvers waiting for every upload to settle and drain. */
  uploadWaiters: (() => void)[];
};

/** Outcome of detaching a completed segment: its file URI, or a failed stop. */
type CapturedSegment = { ok: true; uri: string | null } | { ok: false };

/** Outcome of stopping the outgoing segment and handing off capture to the successor. */
type HandOffResult =
  | { ok: true; uri: string | null; nextStarted: boolean }
  | { ok: false; nextStarted: boolean };

type AnyListener = (event: VoiceInputNativeEvent[keyof VoiceInputNativeEvent]) => void;

/**
 * Release a recorder exactly once. `SharedObject.release()` throws on a
 * second call, and the abort/finish paths can race for the same handle.
 */
function releaseRecorder(handle: RecorderHandle): void {
  if (handle.released) {
    return;
  }
  handle.released = true;
  try {
    handle.recorder.release();
  } catch {
    // The native object may already be gone; nothing left to free.
  }
}

/**
 * Delete a recording file, best-effort. A missing or undeletable file must
 * never change the session outcome, so every failure is swallowed. A null or
 * empty URI means the recorder never produced a file.
 */
async function deleteRecordingFile(
  deleteRecording: (uri: string) => void | Promise<void>,
  uri: string | null
): Promise<void> {
  if (uri === null || uri === '') {
    return;
  }
  try {
    await deleteRecording(uri);
  } catch {
    // Cleanup is best-effort; the session outcome is already decided.
  }
}

/**
 * Free a recorder and delete its file once the engine stops owning it. The URI
 * is read before `release()`: a released shared object refuses the read.
 */
async function releaseAndDeleteRecording(
  handle: RecorderHandle,
  deleteRecording: (uri: string) => void | Promise<void>
): Promise<void> {
  let uri: string | null = null;
  try {
    uri = handle.recorder.uri;
  } catch {
    // A recorder that refuses a URI read has no file to delete.
  }
  releaseRecorder(handle);
  await deleteRecordingFile(deleteRecording, uri);
}

/**
 * Discard an aborted recording: end capture, free the native object, then
 * delete the file. A recorder that refuses to stop (sync throw or rejection)
 * still gets released and its file deleted, exactly once.
 */
async function discardRecording(
  handle: RecorderHandle,
  deleteRecording: (uri: string) => void | Promise<void>
): Promise<void> {
  try {
    await handle.recorder.stop();
  } catch {
    // The session is already gone; the cleanup below is what matters.
  }
  await releaseAndDeleteRecording(handle, deleteRecording);
}

/** Cancel a session's pending segment rotation, if one is armed. */
function clearRotationTimer(current: GatewaySession): void {
  if (current.rotationTimer !== null) {
    clearTimeout(current.rotationTimer);
    current.rotationTimer = null;
  }
}

/**
 * Read the live `stopped` flag. A concurrent `stop()` flips it across an
 * await, which control-flow narrowing would otherwise hide.
 */
function isStopped(current: GatewaySession): boolean {
  return current.stopped;
}

/**
 * Read a controller's live aborted flag after an await, where control-flow
 * narrowing from an earlier check would otherwise hide a concurrent abort.
 */
function isAborted(controller: AbortController): boolean {
  return controller.signal.aborted;
}

/** Read the live failed flag across awaits; see `isStopped`. */
function hasFailed(current: GatewaySession): boolean {
  return current.failedSequence !== null;
}

/**
 * Gateway transcription engine: record with expo-audio in short segments,
 * upload each finished segment to the Kilo gateway, and emit one final result
 * per segment while the session is still listening. It implements the same
 * `VoiceInputNative` protocol as the OS binding so the controller cannot tell
 * them apart.
 *
 * Event protocol per session: `start` → zero or more `result` (one per
 * transcribed segment, still `listening`) → (`stop()`) `transcribing` →
 * `result`|`error` → `end`. `abort()` ends the session without a result.
 * Every failure path terminalizes with `error` + `end` so the controller's
 * session never hangs; the recorder's native object is released on every path
 * that stops owning it, and each segment file is deleted after its upload.
 */
export function createGatewayVoiceInputEngine(deps: GatewayVoiceInputEngineDeps): VoiceInputNative {
  const upload = deps.upload ?? transcribeRecording;
  const { deleteRecording } = deps;
  const segmentDurationMs = deps.segmentDurationMs ?? GATEWAY_SEGMENT_DURATION_MS;
  const requestedConcurrency = deps.maxConcurrentUploads ?? DEFAULT_MAX_CONCURRENT_UPLOADS;
  const maxConcurrentUploads = Number.isFinite(requestedConcurrency)
    ? Math.max(1, Math.floor(requestedConcurrency))
    : DEFAULT_MAX_CONCURRENT_UPLOADS;
  const listeners = new Map<keyof VoiceInputNativeEvent, Set<AnyListener>>();
  let session: GatewaySession | null = null;

  const emit = <K extends keyof VoiceInputNativeEvent>(
    event: K,
    payload: VoiceInputNativeEvent[K]
  ): void => {
    const set = listeners.get(event);
    if (!set) {
      return;
    }
    for (const listener of set) {
      try {
        (listener as (event: VoiceInputNativeEvent[K]) => void)(payload);
      } catch {
        // One subscriber must never break the session's protocol: the other
        // listeners, the recorder cleanup and the terminal `end` still run.
        // The event name alone identifies the throw site; the payload (a
        // transcript) stays out of telemetry.
        captureTelemetry({
          level: 'error',
          message: `voice-input listener threw on ${event}`,
          tags: { 'error.subsystem': 'voice-input', 'error.operation': 'dispatch' },
        });
      }
    }
  };

  /** True once another session (or `abort()`) has taken ownership. */
  const stale = (current: GatewaySession): boolean => session !== current;

  const endSession = (current: GatewaySession): void => {
    if (session === current) {
      session = null;
    }
    emit('end', null);
  };

  const releaseUploadWaiters = (current: GatewaySession): void => {
    if (current.uploadWaiters.length === 0) {
      return;
    }
    const waiters = current.uploadWaiters;
    current.uploadWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  };

  const notifyUploadWaiters = (current: GatewaySession): void => {
    if (
      current.uploadQueue.length > 0 ||
      current.activeUploads.size > 0 ||
      current.outcomes.size > 0
    ) {
      return;
    }
    releaseUploadWaiters(current);
  };

  /** Abort every in-flight upload and delete the files of unstarted segments. */
  const cancelPendingUploads = (current: GatewaySession): void => {
    for (const task of current.activeUploads.values()) {
      task.controller?.abort();
    }
    const queued = current.uploadQueue;
    current.uploadQueue = [];
    for (const task of queued) {
      void deleteRecordingFile(deleteRecording, task.uri);
    }
  };

  /** Drop queued segments matching `predicate`, deleting their files. */
  const discardQueuedUploads = (
    current: GatewaySession,
    predicate: (task: SegmentTask) => boolean
  ): void => {
    const kept: SegmentTask[] = [];
    for (const task of current.uploadQueue) {
      if (predicate(task)) {
        void deleteRecordingFile(deleteRecording, task.uri);
      } else {
        kept.push(task);
      }
    }
    current.uploadQueue = kept;
  };

  /**
   * Terminalize the session on a failure. The rotation timer is cleared and
   * any recorder the session still owns is discarded: a failure can land
   * between rotations, when a fresh segment is already recording.
   */
  const fail = (current: GatewaySession, code: GatewayVoiceInputEngineErrorCode): void => {
    if (stale(current)) {
      return;
    }
    emit('error', { error: code, message: `gateway-voice-input: ${code}` });
    clearRotationTimer(current);
    cancelPendingUploads(current);
    const handle = current.handle;
    current.handle = null;
    if (handle) {
      void discardRecording(handle, deleteRecording);
    }
    endSession(current);
    releaseUploadWaiters(current);
  };

  /**
   * Stop a completed segment's recorder and hand back its file URI, freeing
   * the native object but not the file: the upload still needs it.
   */
  const detachSegment = async (handle: RecorderHandle): Promise<CapturedSegment> => {
    try {
      await handle.recorder.stop();
    } catch {
      await releaseAndDeleteRecording(handle, deleteRecording);
      return { ok: false };
    }
    let uri: string | null = null;
    try {
      uri = handle.recorder.uri;
    } catch {
      // A recorder that refuses a URI read has no file to delete.
    }
    releaseRecorder(handle);
    return { ok: true, uri };
  };

  /**
   * Finish the outgoing segment and move capture to the successor in one
   * handoff. The successor was already prepared while the outgoing recorder
   * was still capturing, so only the native stop separates the two captures:
   * the recorder is exclusive, so the successor must not start before the
   * outgoing recorder stops, but it starts immediately after it does. The
   * outgoing file URI is read, and its recorder released, once the successor
   * is live.
   */
  const stopAndHandOff = async (
    current: GatewaySession,
    previous: RecorderHandle,
    next: RecorderHandle
  ): Promise<HandOffResult> => {
    try {
      await previous.recorder.stop();
    } catch {
      await releaseAndDeleteRecording(previous, deleteRecording);
      return { ok: false, nextStarted: false };
    }
    if (stale(current) || hasFailed(current)) {
      await releaseAndDeleteRecording(previous, deleteRecording);
      return { ok: false, nextStarted: false };
    }
    const stoppedDuringStop = isStopped(current);
    if (!stoppedDuringStop) {
      try {
        next.recorder.record();
      } catch {
        await releaseAndDeleteRecording(previous, deleteRecording);
        return { ok: false, nextStarted: false };
      }
    }
    let uri: string | null = null;
    try {
      uri = previous.recorder.uri;
    } catch {
      // A recorder that refuses a URI read has no file to delete.
    }
    releaseRecorder(previous);
    return { ok: true, uri, nextStarted: !stoppedDuringStop };
  };

  /**
   * Begin capture on a prepared recorder. A native refusal terminalizes the
   * session; the caller still owns the handle and must release it.
   */
  const startRecorder = (current: GatewaySession, handle: RecorderHandle): boolean => {
    try {
      handle.recorder.record();
      return true;
    } catch {
      if (!stale(current) && !hasFailed(current)) {
        fail(current, 'client');
      }
      return false;
    }
  };

  /**
   * Read one credential value, folding a synchronous throw or rejection into
   * a settled result so parallel reads can be classified in the original
   * model-then-auth order.
   */
  const settleCredentialRead = <T>(
    read: () => Promise<T>
  ): Promise<{ ok: true; value: T } | { ok: false }> => {
    try {
      return read().then(
        value => ({ ok: true as const, value }),
        () => ({ ok: false as const })
      );
    } catch {
      return Promise.resolve({ ok: false as const });
    }
  };

  /** Resolve session-scoped credentials once, shared by all uploads. */
  const loadCredentials = async (current: GatewaySession): Promise<CredentialsResolution> => {
    // The three reads are independent; launch them together so resolution
    // takes the slowest read instead of the sum of all three.
    const [modelRead, authRead, organizationRead] = await Promise.all([
      settleCredentialRead(() => deps.readModelId()),
      settleCredentialRead(() => deps.readAuthToken()),
      settleCredentialRead(() => deps.readOrganizationId()),
    ]);
    if (!modelRead.ok) {
      return stale(current) ? { status: 'aborted' } : { status: 'error', code: 'client' };
    }
    if (stale(current)) {
      return { status: 'aborted' };
    }
    if (modelRead.value === null) {
      return { status: 'error', code: 'gateway-no-model' };
    }
    if (!authRead.ok || !organizationRead.ok) {
      return stale(current) ? { status: 'aborted' } : { status: 'error', code: 'client' };
    }
    if (stale(current)) {
      return { status: 'aborted' };
    }
    if (authRead.value === null || authRead.value === '') {
      // Without a token the gateway will answer 401; tell the user to sign in
      // instead of burning an upload round-trip.
      return { status: 'error', code: 'gateway-auth' };
    }
    return {
      status: 'ok',
      credentials: {
        authToken: authRead.value,
        model: modelRead.value,
        organizationId: organizationRead.value,
      },
    };
  };

  const resolveCredentials = (current: GatewaySession): Promise<CredentialsResolution> => {
    current.credentialsPromise ??= loadCredentials(current);
    return current.credentialsPromise;
  };

  /**
   * Transcribe one finished segment and classify its outcome. Nothing is
   * emitted here: callers buffer the outcome and emit strictly in recording
   * sequence order. An aborted or superseded task returns `'aborted'`.
   */
  const uploadSegment = async (
    current: GatewaySession,
    uri: string,
    controller: AbortController
  ): Promise<SegmentOutcome | 'aborted'> => {
    if (stale(current)) {
      return 'aborted';
    }
    const resolution = await resolveCredentials(current);
    if (resolution.status === 'aborted' || stale(current)) {
      return 'aborted';
    }
    if (resolution.status === 'error') {
      return { kind: 'error', code: resolution.code };
    }
    if (controller.signal.aborted) {
      return 'aborted';
    }
    const credentials = resolution.credentials;
    let result: TranscribeRecordingResult | undefined = undefined;
    try {
      result = await upload({
        recordingUri: uri,
        model: credentials.model,
        language: current.languageTag,
        organizationId: credentials.organizationId,
        authToken: credentials.authToken,
        signal: controller.signal,
      });
    } catch {
      if (isAborted(controller) || stale(current)) {
        return 'aborted';
      }
      return { kind: 'error', code: 'client' };
    }
    if (isAborted(controller) || stale(current)) {
      return 'aborted';
    }
    const classification = classifyTranscriptionFailure(result);
    if (classification === 'success') {
      return result.ok && result.text.trim() !== ''
        ? { kind: 'result', text: result.text }
        : { kind: 'empty' };
    }
    if (classification === 'no-speech') {
      // An empty segment is skipped silently; `stop()` reports no-speech
      // only when the whole session produced nothing.
      return { kind: 'empty' };
    }
    return { kind: 'error', code: GATEWAY_ERROR_CODES[classification] };
  };

  /** Record the earliest failed sequence and discard everything after it. */
  const noteSegmentFailure = (current: GatewaySession, sequence: number): void => {
    const existing = current.failedSequence;
    if (existing !== null && sequence >= existing) {
      return;
    }
    current.failedSequence = sequence;
    for (const key of current.outcomes.keys()) {
      if (key > sequence) {
        current.outcomes.delete(key);
      }
    }
    for (const task of current.activeUploads.values()) {
      if (task.sequence > sequence) {
        task.controller?.abort();
      }
    }
    discardQueuedUploads(current, task => task.sequence > sequence);
    clearRotationTimer(current);
    const handle = current.handle;
    current.handle = null;
    if (handle) {
      void discardRecording(handle, deleteRecording);
    }
  };

  /** Terminalize an upload failure once every earlier result has emitted. */
  const failOrdered = (current: GatewaySession, code: GatewayVoiceInputEngineErrorCode): void => {
    if (stale(current)) {
      return;
    }
    emit('error', { error: code, message: `gateway-voice-input: ${code}` });
    clearRotationTimer(current);
    cancelPendingUploads(current);
    const handle = current.handle;
    current.handle = null;
    if (handle) {
      void discardRecording(handle, deleteRecording);
    }
    endSession(current);
    releaseUploadWaiters(current);
  };

  /** Emit the session's single `transcribing` transition at most once. */
  const emitTranscribingOnce = (current: GatewaySession): void => {
    if (current.transcribingEmitted) {
      return;
    }
    current.transcribingEmitted = true;
    emit('transcribing', null);
  };

  /** Emit buffered outcomes in recording sequence order. */
  const flushOutcomes = (current: GatewaySession): void => {
    while (!stale(current)) {
      const outcome = current.outcomes.get(current.nextEmitSequence);
      if (!outcome) {
        return;
      }
      current.outcomes.delete(current.nextEmitSequence);
      current.nextEmitSequence += 1;
      if (outcome.kind === 'result') {
        current.producedText = true;
        emit('result', {
          isFinal: true,
          results: [{ transcript: outcome.text, confidence: 1, segments: [] }],
        });
        if (stale(current)) {
          return;
        }
        emit('progress', null);
      } else if (outcome.kind === 'empty') {
        emit('progress', null);
      } else {
        failOrdered(current, outcome.code);
        return;
      }
    }
  };

  const runUploadTask = async (current: GatewaySession, task: SegmentTask): Promise<void> => {
    const controller = new AbortController();
    task.controller = controller;
    current.activeUploads.set(task.sequence, task);
    let outcome: SegmentOutcome | 'aborted' = 'aborted';
    try {
      outcome = await uploadSegment(current, task.uri, controller);
    } catch {
      // `uploadSegment` handles its own known failures, so reaching this catch
      // means an unexpected defect. Never drop the segment silently, and
      // never report the recording: only the event name is sent.
      captureTelemetry({
        level: 'error',
        message: 'voice-input segment upload threw',
        tags: { 'error.subsystem': 'voice-input', 'error.operation': 'segment-upload' },
      });
      outcome = { kind: 'error', code: 'client' };
    }
    // Free the upload slot and process the outcome before best-effort file
    // cleanup: a slow delete must not stall slot reuse, ordered emission, or
    // failure terminalization.
    current.activeUploads.delete(task.sequence);
    void deleteRecordingFile(deleteRecording, task.uri);
    if (stale(current)) {
      releaseUploadWaiters(current);
      return;
    }
    if (current.failedSequence !== null && task.sequence > current.failedSequence) {
      pumpUploads(current);
      notifyUploadWaiters(current);
      return;
    }
    if (outcome === 'aborted') {
      pumpUploads(current);
      notifyUploadWaiters(current);
      return;
    }
    if (outcome.kind === 'error') {
      noteSegmentFailure(current, task.sequence);
      if (current.failedSequence === null || task.sequence <= current.failedSequence) {
        current.outcomes.set(task.sequence, outcome);
      }
    } else {
      current.outcomes.set(task.sequence, outcome);
    }
    flushOutcomes(current);
    pumpUploads(current);
    notifyUploadWaiters(current);
  };

  /** Start queued uploads while a concurrency slot is free. */
  const pumpUploads = (current: GatewaySession): void => {
    while (
      !stale(current) &&
      current.uploadQueue.length > 0 &&
      current.activeUploads.size < current.maxConcurrentUploads
    ) {
      const task = current.uploadQueue.shift();
      if (!task) {
        return;
      }
      if (current.failedSequence !== null && task.sequence > current.failedSequence) {
        void deleteRecordingFile(deleteRecording, task.uri);
      } else {
        void runUploadTask(current, task);
      }
    }
  };

  /**
   * Enqueue one segment upload in recording order. The pool starts it now if
   * a slot is free, otherwise the next settled upload starts it immediately.
   */
  const enqueueSegmentUpload = (current: GatewaySession, uri: string): void => {
    const sequence = current.nextEnqueueSequence;
    current.nextEnqueueSequence += 1;
    if (stale(current)) {
      void deleteRecordingFile(deleteRecording, uri);
      return;
    }
    current.uploadQueue.push({ sequence, uri, controller: null });
    pumpUploads(current);
  };

  /**
   * Create and prepare a fresh recorder, leaving it ready but not yet
   * recording. Returns null when the session was taken over while preparing or
   * when preparation failed (which already terminalized the session); the
   * caller owns the returned handle and starts capture with `startRecorder`
   * when it becomes the session's recorder.
   */
  const prepareRecorder = async (current: GatewaySession): Promise<RecorderHandle | null> => {
    let handle: RecorderHandle | null = null;
    try {
      await deps.setAudioMode({ allowsRecording: true });
      if (stale(current) || hasFailed(current)) {
        return null;
      }
      const recorder = deps.createRecorder();
      handle = { recorder, released: false };
      try {
        await recorder.prepareToRecordAsync();
      } catch {
        await releaseAndDeleteRecording(handle, deleteRecording);
        handle = null;
        if (!stale(current) && !hasFailed(current)) {
          fail(current, 'client');
        }
        return null;
      }
      if (stale(current) || hasFailed(current)) {
        await releaseAndDeleteRecording(handle, deleteRecording);
        handle = null;
        return null;
      }
      return handle;
    } catch {
      if (handle) {
        await releaseAndDeleteRecording(handle, deleteRecording);
      }
      if (!stale(current) && !hasFailed(current)) {
        fail(current, 'client');
      }
      return null;
    }
  };

  /**
   * End a stopped session once every queued segment upload has landed. Drains
   * the whole chain before deciding no-speech, so the last segment's result is
   * counted. Idempotent: only the first caller emits `end`.
   */
  const finalizeStop = async (current: GatewaySession): Promise<void> => {
    if (current.finalizing) {
      return;
    }
    current.finalizing = true;
    clearRotationTimer(current);
    try {
      // Wait until every enqueued segment has settled and drained in order.
      while (
        !stale(current) &&
        (current.uploadQueue.length > 0 ||
          current.activeUploads.size > 0 ||
          current.outcomes.size > 0)
      ) {
        // eslint-disable-next-line no-await-in-loop -- each pass waits for the next upload state change
        await new Promise<void>(resolve => {
          current.uploadWaiters.push(resolve);
        });
      }
      if (stale(current)) {
        return;
      }
      if (!current.producedText) {
        // Reuse the OS recognizer's empty-recording copy: same user-facing state.
        fail(current, 'no-speech');
        return;
      }
      endSession(current);
    } finally {
      current.finalizing = false;
    }
  };

  /**
   * Stop the segment captured by `stop()`/`startPrep`, upload it, then
   * finalize. Used on the paths that already emitted `transcribing`.
   */
  const completeSegmentAndFinalize = async (
    current: GatewaySession,
    handle: RecorderHandle
  ): Promise<void> => {
    const captured = await detachSegment(handle);
    if (stale(current) || hasFailed(current)) {
      if (captured.ok) {
        await deleteRecordingFile(deleteRecording, captured.uri);
      }
      return;
    }
    if (!captured.ok || captured.uri === null || captured.uri === '') {
      fail(current, 'client');
      return;
    }
    enqueueSegmentUpload(current, captured.uri);
    await finalizeStop(current);
  };

  /**
   * One segment elapsed: prepare a successor while the finished segment is
   * still recording, then stop the finished segment and start the successor in
   * one handoff — the microphone is never idle for the successor's creation,
   * preparation or audio-mode setup. A `stop()` that raced this rotation
   * already emitted `transcribing`; the continuation captures and finalizes
   * on its behalf.
   */
  const rotateSegment = async (current: GatewaySession): Promise<void> => {
    clearRotationTimer(current);
    if (
      stale(current) ||
      current.stopped ||
      current.finalizing ||
      current.failedSequence !== null
    ) {
      return;
    }
    current.rotationInFlight = true;
    try {
      const disposeSuccessor = (handle: RecorderHandle, started: boolean): Promise<void> =>
        started
          ? discardRecording(handle, deleteRecording)
          : releaseAndDeleteRecording(handle, deleteRecording);
      const next = await prepareRecorder(current);
      if (!next) {
        // `prepareRecorder` terminalized the session, or it failed/was taken over.
        return;
      }
      if (stale(current) || hasFailed(current)) {
        await releaseAndDeleteRecording(next, deleteRecording);
        return;
      }
      if (isStopped(current)) {
        await releaseAndDeleteRecording(next, deleteRecording);
        if (stale(current) || hasFailed(current)) {
          return;
        }
        const active = current.handle;
        current.handle = null;
        emitTranscribingOnce(current);
        if (active) {
          void completeSegmentAndFinalize(current, active);
        } else {
          void finalizeStop(current);
        }
        return;
      }
      const previous = current.handle;
      current.handle = null;
      if (previous) {
        const captured = await stopAndHandOff(current, previous, next);
        if (!captured.ok || captured.uri === null || captured.uri === '') {
          await disposeSuccessor(next, captured.nextStarted);
          if (!stale(current) && !hasFailed(current)) {
            fail(current, 'client');
          }
          return;
        }
        if (stale(current) || hasFailed(current)) {
          await disposeSuccessor(next, captured.nextStarted);
          await deleteRecordingFile(deleteRecording, captured.uri);
          return;
        }
        if (!captured.nextStarted) {
          await releaseAndDeleteRecording(next, deleteRecording);
          if (stale(current) || hasFailed(current)) {
            await deleteRecordingFile(deleteRecording, captured.uri);
            return;
          }
          enqueueSegmentUpload(current, captured.uri);
          emitTranscribingOnce(current);
          void finalizeStop(current);
          return;
        }
        enqueueSegmentUpload(current, captured.uri);
      } else if (!startRecorder(current, next)) {
        await releaseAndDeleteRecording(next, deleteRecording);
        return;
      }
      if (stale(current) || hasFailed(current)) {
        // The session was aborted, failed, or replaced mid-rotation; its
        // recorder is the successor, which abort could not see while it was
        // being handed off, so stop and free it here.
        await discardRecording(next, deleteRecording);
        return;
      }
      current.handle = next;
      if (isStopped(current)) {
        // `stop()` arrived while rotating; it already emitted `transcribing`.
        emitTranscribingOnce(current);
        current.handle = null;
        void completeSegmentAndFinalize(current, next);
        return;
      }
      scheduleRotation(current);
    } finally {
      current.rotationInFlight = false;
    }
  };

  /** Arm the next segment rotation unless the session is stopping or gone. */
  const scheduleRotation = (current: GatewaySession): void => {
    if (
      stale(current) ||
      current.stopped ||
      current.finalizing ||
      current.failedSequence !== null
    ) {
      return;
    }
    current.rotationTimer = setTimeout(() => {
      current.rotationTimer = null;
      void rotateSegment(current);
    }, segmentDurationMs);
  };

  const startPrep = async (current: GatewaySession): Promise<void> => {
    const handle = await prepareRecorder(current);
    if (!handle) {
      return;
    }
    if (stale(current)) {
      await releaseAndDeleteRecording(handle, deleteRecording);
      return;
    }
    if (!startRecorder(current, handle)) {
      await releaseAndDeleteRecording(handle, deleteRecording);
      return;
    }
    // Only hand the recorder to `stop()`/`abort()` once it can actually
    // record; while preparing, `stop()` sets `stopRequested` instead.
    current.handle = handle;
    emit('start', null);
    if (stale(current)) {
      return;
    }
    current.recordingStarted = true;
    // Warm the session's single credential resolution now that capture is live
    // so the model/token/organization reads overlap dictation instead of
    // landing on the post-stop upload path. Errors stay in the shared promise
    // and surface only through the ordered upload path.
    void resolveCredentials(current);
    if (current.stopped) {
      // `stop()` arrived while we were still preparing: emit transcribing
      // after start, then run the upload path so the session terminalizes.
      emitTranscribingOnce(current);
      current.handle = null;
      void completeSegmentAndFinalize(current, handle);
      return;
    }
    scheduleRotation(current);
  };

  return {
    addListener(event, listener) {
      const boxed = listener as AnyListener;
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(boxed);
      return {
        remove: (): void => {
          listeners.get(event)?.delete(boxed);
        },
      };
    },
    getPermissions: async (): Promise<VoiceInputNativePermission> => {
      const response = await getRecordingPermissionsAsync();
      return { granted: response.granted, canAskAgain: response.canAskAgain };
    },
    requestPermissions: async (): Promise<VoiceInputNativePermission> => {
      const response = await requestRecordingPermissionsAsync();
      return { granted: response.granted, canAskAgain: response.canAskAgain };
    },
    // The gateway path works wherever the network does — that is the point
    // of the setting, and it is what makes the mic button appear on devices
    // whose OS recognizer is missing.
    isRecognitionAvailable: () => true,
    // The gateway `start()` ignores the continuous flag; real time comes from
    // the engine's segment rotation, not from the OS recognizer.
    supportsContinuousRecognition: () => false,
    supportsOnDevice: () => false,
    start: (options: VoiceInputNativeStartOptions): void => {
      // The controller serializes ownership (it aborts the previous session
      // before starting the next), but a direct caller may not. Drop any
      // still-live session so its rotation timer and recorder cannot outlive
      // the new session; the replacement is what makes the old one `stale`.
      const previous = session;
      if (previous) {
        previous.stopped = true;
        clearRotationTimer(previous);
        cancelPendingUploads(previous);
        releaseUploadWaiters(previous);
        const previousHandle = previous.handle;
        previous.handle = null;
        if (previousHandle) {
          void discardRecording(previousHandle, deleteRecording);
        }
      }
      // Any previous session's upload (if still in flight) owns its own abort
      // controller and cannot emit into this one.
      const current: GatewaySession = {
        activeUploads: new Map(),
        credentialsPromise: null,
        failedSequence: null,
        finalizing: false,
        handle: null,
        languageTag: options.lang,
        maxConcurrentUploads,
        nextEmitSequence: 0,
        nextEnqueueSequence: 0,
        outcomes: new Map(),
        producedText: false,
        recordingStarted: false,
        rotationInFlight: false,
        rotationTimer: null,
        stopped: false,
        stopRequested: false,
        transcribingEmitted: false,
        uploadQueue: [],
        uploadWaiters: [],
      };
      session = current;
      void startPrep(current);
    },
    stop: (): void => {
      const current = session;
      if (!current || current.stopped) {
        return;
      }
      current.stopped = true;
      clearRotationTimer(current);
      if (current.failedSequence !== null) {
        // A failed segment already stopped capture. This first stop still
        // owns the `transcribing` transition while earlier segments drain,
        // without capturing or uploading another segment.
        emitTranscribingOnce(current);
        return;
      }
      if (current.rotationInFlight) {
        // A rotation is mid-flight; its continuation still captures and
        // uploads the in-flight segment, but the stop transition is emitted
        // now so a race with failure cleanup cannot lose it.
        emitTranscribingOnce(current);
        return;
      }
      const handle = current.handle;
      if (!handle) {
        // Still preparing; `startPrep` runs the upload path when it lands.
        current.stopRequested = true;
        return;
      }
      // Synchronous first signal: the UI flips to "Transcribing…" before the
      // recorder stop / upload awaits begin.
      emitTranscribingOnce(current);
      current.handle = null;
      void completeSegmentAndFinalize(current, handle);
    },
    abort: (): void => {
      const current = session;
      session = null;
      if (!current) {
        return;
      }
      current.stopped = true;
      clearRotationTimer(current);
      cancelPendingUploads(current);
      const handle = current.handle;
      current.handle = null;
      if (handle) {
        void discardRecording(handle, deleteRecording);
      }
      emit('end', null);
      releaseUploadWaiters(current);
    },
  };
}
