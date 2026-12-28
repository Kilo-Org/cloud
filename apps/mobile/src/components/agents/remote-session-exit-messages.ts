import { i18n } from '@/i18n';
import {
  REMOTE_SESSION_EXIT_NOT_SUPPORTED,
  REMOTE_SESSION_EXIT_UNAVAILABLE,
  REMOTE_SESSION_EXIT_UPGRADE_PREFIX,
} from '@kilocode/cloud-agent-sdk/remote-session-exit-messages';

// Imported via the dependency-light SDK subpath (avoids the barrel's `@/` aliases).

const NON_RETRYABLE_EXIT_MESSAGES: ReadonlySet<string> = new Set([
  REMOTE_SESSION_EXIT_NOT_SUPPORTED,
  REMOTE_SESSION_EXIT_UNAVAILABLE,
]);

/**
 * True when a pinned SDK exit message is permanent, so a retry can never
 * succeed. Matched in English because the producer is the SDK.
 */
export function isNonRetryableExitError(message: string): boolean {
  if (NON_RETRYABLE_EXIT_MESSAGES.has(message)) {
    return true;
  }
  return message.startsWith(REMOTE_SESSION_EXIT_UPGRADE_PREFIX);
}

/**
 * Catalog copy for a pinned SDK exit message, or null when it is not one. The
 * SDK produces the pinned messages in English; matching them here lets every
 * surface show the reader their own language.
 */
export function exitErrorCopy(message: string): string | null {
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
