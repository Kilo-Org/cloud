import {
  type DisconnectNotice,
  type HostKeyRequest,
  type KeyboardInteractiveRequest,
} from '../../../../modules/kilo-ssh/src';

import { hostPattern } from '../known-host-pattern';
import { trustHostKey } from '../known-hosts';
import { sshPackage } from '../native';
import { sshDatabase } from '../store';
import { forgetSession } from './connection';
import { fail } from './fail';
import { type HostKeyVerdict, judgeHostKey } from './host-key';
import { canProceedWithSessionWork, live, type LiveSession, setPhase } from './live';
import { patchSession, sessionById } from './session-store';
import { type SshHostKeyAwaiting, type SshHostKeyDecision } from './types';

/** A host key was offered: judge it against the store and ask if it is new. */
export function handleHostKey(request: HostKeyRequest): void {
  const entry = findConnecting(request.attemptId);
  if (entry === null) {
    void answerHostKey(request.requestId, false);
    return;
  }
  void judgeOfferedKey(entry, request);
}

/** Answers the host-key sheet of a session. */
export function respondToHostKey(
  entry: LiveSession,
  pending: SshHostKeyAwaiting,
  decision: SshHostKeyDecision
): void {
  void recordDecision(entry, pending, decision);
}

/** Answers one keyboard-interactive round; `null` cancels authentication. */
export function answerPrompts(requestId: string, answers: string[] | null): void {
  void sendPrompts(requestId, answers);
}

/** The native connection ended under its session, or under one of its hops. */
export function handleDisconnect(notice: DisconnectNotice): void {
  for (const entry of live.values()) {
    if (entry.nativeSessionId === notice.sessionId) {
      entry.nativeSessionId = null;
      patchSession(entry.id, { nativeSessionId: null });
      // The core reports a disconnect before it has released the session, and
      // a session left in its registry keeps the connection state the next
      // attempt to the same host waits on. Closing it is what lets a retry
      // reach the network again.
      void forgetSession(notice.sessionId);
      fail(entry, 'disconnected', { origin: dropOrigin(entry) });
      return;
    }
    const hop = entry.jumpSessionIds.indexOf(notice.sessionId);
    if (hop !== -1) {
      // A hop that dropped takes the target's path with it, so the whole chain
      // is retried from the outermost surviving session.
      entry.jumpSessionIds.splice(hop, 1);
      void forgetSession(notice.sessionId);
      fail(entry, 'disconnected', { origin: dropOrigin(entry) });
      return;
    }
  }
}

/**
 * Whether a drop ended an established session or one still opening. The target
 * id is set before the shell opens, so the phase — not the id — tells them
 * apart: a drop in that window is the connection's own failure, not a
 * reconnect.
 */
function dropOrigin(entry: LiveSession): 'connect' | 'session' {
  const established = entry.reconnecting || sessionById(entry.id)?.phase.kind === 'connected';
  return established ? 'session' : 'connect';
}

const MAX_KEYBOARD_INTERACTIVE_PROMPTS = 16;
const MAX_KEYBOARD_INTERACTIVE_FIELD_BYTES = 4 * 1024;
const MAX_KEYBOARD_INTERACTIVE_TOTAL_BYTES = 16 * 1024;
const UTF8_ENCODER = new TextEncoder();

function isOversizedPromptRequest(request: KeyboardInteractiveRequest): boolean {
  if (request.prompts.length > MAX_KEYBOARD_INTERACTIVE_PROMPTS) {
    return true;
  }
  const nameBytes = UTF8_ENCODER.encode(request.name).byteLength;
  const instructionsBytes = UTF8_ENCODER.encode(request.instructions).byteLength;
  if (
    nameBytes > MAX_KEYBOARD_INTERACTIVE_FIELD_BYTES ||
    instructionsBytes > MAX_KEYBOARD_INTERACTIVE_FIELD_BYTES
  ) {
    return true;
  }
  let totalBytes = nameBytes + instructionsBytes;
  if (totalBytes > MAX_KEYBOARD_INTERACTIVE_TOTAL_BYTES) {
    return true;
  }
  for (const prompt of request.prompts) {
    const promptBytes = UTF8_ENCODER.encode(prompt.text).byteLength;
    if (promptBytes > MAX_KEYBOARD_INTERACTIVE_FIELD_BYTES) {
      return true;
    }
    totalBytes += promptBytes;
    if (totalBytes > MAX_KEYBOARD_INTERACTIVE_TOTAL_BYTES) {
      return true;
    }
  }
  return false;
}

/** A keyboard-interactive round the server is waiting on. */
export function handlePrompts(request: KeyboardInteractiveRequest): void {
  const entry = findConnecting(request.attemptId);
  if (
    (entry !== null && !canProceedWithSessionWork(entry)) ||
    entry?.prompts !== null ||
    isOversizedPromptRequest(request)
  ) {
    answerPrompts(request.requestId, null);
    return;
  }
  if (request.prompts.length === 0) {
    answerPrompts(request.requestId, []);
    return;
  }
  entry.prompts = {
    requestId: request.requestId,
    name: request.name,
    instructions: request.instructions,
    prompts: request.prompts.map(prompt => ({ text: prompt.text, echo: prompt.echo })),
    hostTarget: entry.connectAttemptTarget ?? null,
  };
  setPhase(entry, { kind: 'awaiting-prompts', prompts: entry.prompts });
}

async function judgeOfferedKey(entry: LiveSession, request: HostKeyRequest): Promise<void> {
  const awaiting: SshHostKeyAwaiting = {
    requestId: request.requestId,
    connectAttemptId: request.attemptId,
    hostPattern: hostPattern(request.host, request.port),
    algorithm: request.algorithm,
    publicKeyBase64: request.publicKeyBase64,
    fingerprintSha256: request.fingerprintSha256,
    knownAlgorithm: null,
    knownFingerprintSha256: null,
  };
  const verdict = await readVerdict(awaiting);
  if (
    verdict === null ||
    !canProceedWithSessionWork(entry) ||
    entry.connectAttemptId !== request.attemptId
  ) {
    await answerHostKey(request.requestId, false);
    return;
  }
  if (verdict.kind === 'trusted') {
    await answerHostKey(request.requestId, true);
    return;
  }
  entry.hostKey =
    verdict.kind === 'mismatch'
      ? {
          ...awaiting,
          knownAlgorithm: verdict.knownAlgorithm,
          knownFingerprintSha256: verdict.knownFingerprintSha256,
        }
      : awaiting;
  setPhase(entry, { kind: 'awaiting-host-key', hostKey: entry.hostKey });
}

/** The store's verdict, or `null` when it cannot be read: then the key is refused. */
async function readVerdict(awaiting: SshHostKeyAwaiting): Promise<HostKeyVerdict | null> {
  try {
    const db = await sshDatabase();
    return judgeHostKey(db, awaiting);
  } catch {
    return null;
  }
}

async function recordDecision(
  entry: LiveSession,
  pending: SshHostKeyAwaiting,
  decision: SshHostKeyDecision
): Promise<void> {
  const capturedAttemptId = pending.connectAttemptId;
  if (
    decision === 'cancel' ||
    pending.knownFingerprintSha256 !== null ||
    entry.connectAttemptId !== capturedAttemptId ||
    !canProceedWithSessionWork(entry)
  ) {
    await answerHostKey(pending.requestId, false);
    return;
  }
  try {
    const db = await sshDatabase();
    if (entry.connectAttemptId !== capturedAttemptId || !canProceedWithSessionWork(entry)) {
      await answerHostKey(pending.requestId, false);
      return;
    }
    const verdict = judgeHostKey(db, pending);
    if (verdict.kind === 'mismatch') {
      await answerHostKey(pending.requestId, false);
      return;
    }
    if (decision === 'save' && verdict.kind === 'unknown') {
      trustHostKey(db, {
        hostPattern: pending.hostPattern,
        keyAlgorithm: pending.algorithm,
        publicKeyBase64: pending.publicKeyBase64,
        fingerprintSha256: pending.fingerprintSha256,
      });
    }
  } catch {
    // The connection is still trusted for its own lifetime; the next one asks
    // again because nothing was stored.
  }
  if (entry.connectAttemptId !== capturedAttemptId || !canProceedWithSessionWork(entry)) {
    await answerHostKey(pending.requestId, false);
    return;
  }
  setPhase(entry, { kind: 'connecting', attempt: entry.attempt });
  await answerHostKey(pending.requestId, true);
}

async function answerHostKey(requestId: string, accept: boolean): Promise<void> {
  try {
    const ssh = await sshPackage();
    ssh.answerHostKey(requestId, accept);
  } catch {
    // The package is gone, and the pending request with it.
  }
}

async function sendPrompts(requestId: string, answers: string[] | null): Promise<void> {
  try {
    const ssh = await sshPackage();
    ssh.answerPrompts(requestId, answers);
  } catch {
    // The package is gone, and the pending request with it.
  }
}

function findConnecting(attemptId: string): LiveSession | null {
  if (!attemptId) {
    return null;
  }
  for (const entry of live.values()) {
    if (entry.connecting && entry.connectAttemptId === attemptId) {
      return entry;
    }
  }
  return null;
}
