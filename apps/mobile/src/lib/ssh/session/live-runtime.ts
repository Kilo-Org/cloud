import { type LiveSession } from './live';

export function clearTimer(entry: LiveSession): void {
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}

/** Clears the typed credentials and pending authentication input of a session. */
export function clearCredentials(entry: LiveSession): void {
  entry.passwords.clear();
  entry.passphrase = null;
  entry.authHostId = null;
}

/** Clears the timer, in-flight work, and pending request state of one attempt. */
export function clearAttemptRuntime(entry: LiveSession): void {
  clearTimer(entry);
  entry.attemptAbort?.abort();
  entry.attemptAbort = null;
  entry.hostKey = null;
  entry.prompts = null;
  entry.connectAttemptId = null;
  entry.connectAttemptTarget = null;
}

/** Clears all ephemeral runtime state of a live session entry. */
export function clearLiveSessionRuntime(entry: LiveSession): void {
  clearAttemptRuntime(entry);
  clearCredentials(entry);
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  entry.connecting = false;
}
