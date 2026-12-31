import {
  BYOK_INVALID_REQUEST_MESSAGE,
  CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES,
  CLOUD_AGENT_SAFE_FAILURE_MESSAGES,
  CLOUD_AGENT_USER_FAILURE_MESSAGES,
  isCloudAgentExecutionStoppedMessage,
  isCloudAgentMissingAgentMessage,
  isCloudAgentModelCatalogUnavailableMessage,
  WORKSPACE_STOP_RETRY_MESSAGE,
} from '@kilocode/app-shared/cloud-agent-error';

/**
 * Sentinels present only in older stored sessions: historical legacy-plane
 * workspace failures, the SDK's autocommit status, and superseded control-plane
 * copy. They stay exact-compatible so older sessions render as they did when
 * written.
 */
const LEGACY_SAFE_FAILURE_MESSAGES = [
  'GitHub repository authentication failed. Check that the GitHub App is installed and has access to this repository.',
  'GitHub credential service is unavailable. Please try again.',
  'GitHub credential resolution failed. Please try again.',
  'Commit failed',
  'Sandbox billing is unavailable',
  'Container limit reached (20 per personal account or 50 per organization). Stop an existing container before starting another.',
] as const;

/**
 * The canonical server safe-failure copy plus the historical sentences still
 * persisted by older sessions. None of it is raw provider text, so the status
 * line shows it as-is. A bounded workspace failure appends its detail to the
 * projection line, so a message that starts with one of these plus ": " is the
 * same copy.
 */
const SAFE_FAILURE_MESSAGES = new Set<string>([
  ...CLOUD_AGENT_SAFE_FAILURE_MESSAGES,
  ...LEGACY_SAFE_FAILURE_MESSAGES,
]);

const BYOK_PREFIX = '[BYOK] ';

/**
 * `projectSafeAssistantError` prefixes every safe assistant failure with
 * `[BYOK] ` when the provider is BYOK-owned. Only the exact canonical copy
 * (plus the bounded model-catalog detail variants) is accepted so a provider
 * suffix cannot masquerade as safe copy.
 */
const BYOK_SAFE_ASSISTANT_FAILURE_MESSAGES = new Set<string>(
  [
    ...Object.values(CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES),
    CLOUD_AGENT_USER_FAILURE_MESSAGES.user_interrupt,
  ].map(message => `${BYOK_PREFIX}${message}`)
);

export function isSafeFailureMessage(message: string): boolean {
  if (
    message === WORKSPACE_STOP_RETRY_MESSAGE ||
    message === BYOK_INVALID_REQUEST_MESSAGE ||
    message === `[BYOK] ${BYOK_INVALID_REQUEST_MESSAGE}`
  ) {
    return true;
  }
  if (isCloudAgentExecutionStoppedMessage(message) || isCloudAgentMissingAgentMessage(message)) {
    return true;
  }
  if (
    SAFE_FAILURE_MESSAGES.has(message) ||
    BYOK_SAFE_ASSISTANT_FAILURE_MESSAGES.has(message) ||
    isCloudAgentModelCatalogUnavailableMessage(message)
  ) {
    return true;
  }
  if (
    message.startsWith(BYOK_PREFIX) &&
    isCloudAgentModelCatalogUnavailableMessage(message.slice(BYOK_PREFIX.length))
  ) {
    return true;
  }
  for (const safe of SAFE_FAILURE_MESSAGES) {
    if (message.startsWith(`${safe}: `)) {
      return true;
    }
  }
  return false;
}
