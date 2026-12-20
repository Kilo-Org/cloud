import { CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE } from '@kilocode/app-shared/commerce';
import type { SdkStatusMessageCode } from './types';

/** Canonical English copy for every SDK-authored status message code. */
export const STATUS_MESSAGE_COPY: Record<SdkStatusMessageCode, string> = {
  'agent-connection-lost': 'Agent connection lost',
  'agent-connection-reconnecting': 'Reconnecting…',
  'session-stopped': 'Session stopped',
  'session-terminated': 'Session terminated',
  'setting-up-environment': 'Setting up environment…',
  'wrapping-up': 'Wrapping up…',
  committing: 'Committing…',
  committed: 'Committed',
  'commit-failed': 'Commit failed',
  'message-delivery-failed': 'Message failed to deliver',
  'failed-to-stop-execution': 'Failed to stop execution',
  'child-session-not-found': 'This session is no longer available.',
  'selected-model-unavailable':
    'Selected model is unavailable for Cloud Agent. Choose another available model or select a different agent, then try again.',
  'insufficient-credits': CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE,
  'not-authorized': 'You are not authorized to use the Cloud Agent.',
  'service-unavailable': 'Service is unavailable right now. Please try again.',
  'previous-task-in-progress': 'Previous task is still finishing up. Please wait a moment.',
  'workspace-deleting': 'This workspace is being deleted.',
  'service-temporarily-unavailable':
    'Service is temporarily unavailable. Please retry in a moment.',
  'generic-error': 'Something went wrong. Please retry in a moment.',
  'connection-lost': 'Connection lost. Please retry in a moment.',
  'connection-failed': 'Connection failed. Please retry in a moment.',
};

export const statusMessageFor = (code: SdkStatusMessageCode): string => STATUS_MESSAGE_COPY[code];
