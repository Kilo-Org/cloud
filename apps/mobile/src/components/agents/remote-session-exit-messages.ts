import { i18n } from '@/i18n';
import {
  REMOTE_SESSION_EXIT_NOT_SUPPORTED,
  REMOTE_SESSION_EXIT_UNAVAILABLE,
  REMOTE_SESSION_EXIT_UPGRADE_PREFIX,
} from '@kilocode/cloud-agent-sdk/remote-session-exit-messages';

// Imported via the dependency-light SDK subpath (avoids the barrel's `@/` aliases).

export type ExitErrorClassification = {
  /** Copy for the reader, with pinned SDK messages already localized. */
  message: string;
  /** False only for pinned permanent SDK exit messages. */
  retryable: boolean;
};

/**
 * Catalog copy for a pinned permanent SDK exit message, or null when it is not
 * one. The SDK produces the pinned messages in English; matching them here lets
 * every surface show the reader their own language and agree on retryability.
 */
function pinnedExitErrorCopy(message: string): string | null {
  if (message === REMOTE_SESSION_EXIT_NOT_SUPPORTED) {
    return i18n.t('agentChat.remoteSession.exitNotSupported');
  }
  if (message === REMOTE_SESSION_EXIT_UNAVAILABLE) {
    return i18n.t('agentChat.remoteSession.exitUnavailable');
  }
  if (message.startsWith(REMOTE_SESSION_EXIT_UPGRADE_PREFIX)) {
    return i18n.t('agentChat.remoteSession.exitNeedsNewerCli');
  }
  return null;
}

/**
 * Classify a thrown exit error into its displayed copy and retryability.
 * Pinned SDK messages are permanent (no retry) and localized; any other Error
 * is retryable with its raw message; a non-Error throw falls back to the
 * localized generic failure copy and stays retryable.
 */
export function classifyExitError(error: unknown): ExitErrorClassification {
  const raw =
    error instanceof Error ? error.message : i18n.t('agentChat.remoteSession.failedToExit');
  const localized = pinnedExitErrorCopy(raw);
  if (localized !== null) {
    return { message: localized, retryable: false };
  }
  return { message: raw, retryable: true };
}
