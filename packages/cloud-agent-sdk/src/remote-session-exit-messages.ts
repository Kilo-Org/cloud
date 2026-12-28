// Canonical remote-session exit messages shared by SDK producers and consumer
// classifiers. Zero imports so dependency-light runners can use the subpath.

export const REMOTE_SESSION_EXIT_NOT_SUPPORTED =
  'Remote session exit is not supported for the current session';

export const REMOTE_SESSION_EXIT_UNAVAILABLE =
  'Remote session exit is unavailable for the current session';

export const REMOTE_SESSION_EXIT_UPGRADE_PREFIX = 'Remote slash commands require a newer Kilo CLI';

export const REMOTE_SESSION_EXIT_UPGRADE_REQUIRED_MESSAGE = `${REMOTE_SESSION_EXIT_UPGRADE_PREFIX}. Update Kilo CLI and reconnect.`;
