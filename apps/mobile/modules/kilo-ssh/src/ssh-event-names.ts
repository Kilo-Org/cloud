// generated from ssh-events.json; do not edit by hand.

export const SSH_EVENT_NAMES = [
  'onHostKey',
  'onKeyboardInteractive',
  'onDisconnect',
  'onSessionsChanged',
  'onCommandFinished',
  'onDisconnectAll',
  'onTransferProgress',
  'onForwardError',
] as const;

export type SshEventName = (typeof SSH_EVENT_NAMES)[number];
