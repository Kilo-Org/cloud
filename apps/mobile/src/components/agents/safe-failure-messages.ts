import { WORKSPACE_STOP_RETRY_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';

/**
 * The reader's copy the Durable Object writes through its safe failure
 * projection (services/cloud-agent-next/src/session/safe-failure-projection.ts
 * and the assistant failures it re-exports from src/shared/assistant-failure.ts)
 * plus workspace failure lines the server supplies directly. None of them is
 * raw provider text, so the status line shows them as-is. A bounded workspace
 * failure appends its detail to the projection line, so a message that starts
 * with one of these plus ": " is the same copy.
 */
const SAFE_FAILURE_MESSAGES = new Set([
  // Generic failure codes.
  'Could not connect to the sandbox',
  'Workspace setup failed',
  'Kilo server failed to start',
  'Agent wrapper failed to start',
  'The message could not be delivered',
  'Session metadata is unavailable',
  'No model was selected',
  'Agent wrapper disconnected',
  'Agent wrapper made no execution progress during the watchdog window',
  'Agent wrapper stopped responding',
  'Agent wrapper failed before processing the message',
  'Assistant request failed',
  'Agent wrapper failed while processing the message',
  'No assistant reply was produced',
  'Assistant request failed: insufficient credits',
  'The message was interrupted by the user',
  'The agent container shut down',
  'The message was interrupted',
  'The message failed',
  // Workspace failure subtypes.
  'Repository clone timed out',
  'Repository checkout timed out',
  'Repository authentication failed',
  "GitHub refused the repository operation because the organization has an IP allow list and this container's address is not on it. Start the session on AWS compute, whose fixed egress address can be added to the allow list.",
  'Repository request was rate limited',
  'Repository network request failed',
  'Repository data is corrupt',
  'Repository checkout conflict',
  'Requested repository branch was not found',
  'Workspace setup failed: sandbox storage full',
  'Session import timed out',
  'Session import failed',
  'Setup command timed out',
  'Setup command failed',
  // Classified assistant failures.
  'Assistant request was rate limited',
  'Assistant request failed: model not found',
  'Assistant request was not authorized',
  'Assistant service is unavailable',
  'Assistant request timed out',
  'Assistant request was invalid',
  'The model context limit was exceeded',
  'The model output limit was reached',
  'The model provider blocked the response under its content policy',
  'The model response did not match the required format',
  // Historical legacy-plane workspace failures.
  'GitHub repository authentication failed. Check that the GitHub App is installed and has access to this repository.',
  'GitHub credential service is unavailable. Please try again.',
  'GitHub credential resolution failed. Please try again.',
  // The SDK's autocommit status.
  'Commit failed',
  // Control-plane failure reasons
  // (services/cloud-agent-next/src/control-plane/session/failure-messages.ts).
  'Environment preparation timed out',
  'The agent became unavailable',
  'Sandbox billing requires additional credits',
  'Sandbox billing is unavailable',
  'Container limit reached (20 per personal account or 50 per organization). Stop an existing container before starting another.',
  'Sandbox configuration is invalid or unsupported',
  'The sandbox connection was lost',
  'The sandbox was lost',
  'The agent restarted',
  'The sandbox ran out of memory',
  'Kilo was not responding and was restarted',
  'The turn made no progress',
  'The turn did not complete',
  'The assistant finished its reply, but session completion could not be confirmed. Send a new message to continue.',
  'Prompt delivery failed',
  'The sandbox stopped while waiting for an answer',
  'The turn exceeded its time limit',
]);

export function isSafeFailureMessage(message: string): boolean {
  if (
    message === WORKSPACE_STOP_RETRY_MESSAGE ||
    message === 'Your provider rejected the request. Check your provider account and settings.' ||
    message ===
      '[BYOK] Your provider rejected the request. Check your provider account and settings.'
  ) {
    return true;
  }
  if (SAFE_FAILURE_MESSAGES.has(message)) {
    return true;
  }
  for (const safe of SAFE_FAILURE_MESSAGES) {
    if (message.startsWith(`${safe}: `)) {
      return true;
    }
  }
  return false;
}
