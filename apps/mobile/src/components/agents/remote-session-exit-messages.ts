import { i18n } from '@/i18n';
import {
  REMOTE_SESSION_EXIT_NOT_SUPPORTED,
  REMOTE_SESSION_EXIT_UNAVAILABLE,
  REMOTE_SESSION_EXIT_UPGRADE_PREFIX,
} from '@kilocode/cloud-agent-sdk/remote-session-exit-messages';

// Imported via the dependency-light SDK subpath (avoids the barrel's `@/` aliases).

export type RemoteSessionExitError = {
  /** Copy for the reader, with pinned SDK messages already localized. */
  message: string;
  /** False only for the three permanent SDK exit messages. */
  retryable: boolean;
};

/**
 * Classify a remote-session exit failure in one place. The SDK produces the
 * pinned messages in English; matching them here lets every surface show the
 * reader their own language with consistent retryability.
 */
export function classifyRemoteSessionExitError(error: unknown): RemoteSessionExitError {
  const rawMessage =
    error instanceof Error ? error.message : i18n.t('agentChat.remoteSession.failedToExit');

  if (rawMessage === REMOTE_SESSION_EXIT_NOT_SUPPORTED) {
    return {
      message: i18n.t('agentChat.remoteSession.exitNotSupported'),
      retryable: false,
    };
  }
  if (rawMessage === REMOTE_SESSION_EXIT_UNAVAILABLE) {
    return {
      message: i18n.t('agentChat.remoteSession.exitUnavailable'),
      retryable: false,
    };
  }
  if (rawMessage.startsWith(REMOTE_SESSION_EXIT_UPGRADE_PREFIX)) {
    return {
      message: i18n.t('agentChat.remoteSession.exitNeedsNewerCli'),
      retryable: false,
    };
  }
  return { message: rawMessage, retryable: true };
}
