// generated from ssh-events.json; do not edit by hand.

export const SSH_EVENTS = {
  onHostKey: 'onHostKey',
  onKeyboardInteractive: 'onKeyboardInteractive',
  onDisconnect: 'onDisconnect',
  onSessionsChanged: 'onSessionsChanged',
  onCommandFinished: 'onCommandFinished',
  onDisconnectAll: 'onDisconnectAll',
  onTransferProgress: 'onTransferProgress',
  onForwardError: 'onForwardError',
} as const;

export type SshEventName = (typeof SSH_EVENTS)[keyof typeof SSH_EVENTS];
