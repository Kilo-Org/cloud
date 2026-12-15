/**
 * Environment contract between the wrapper and the replay-only shell launcher.
 * The launcher confines every replay bash command to the workspace and drops
 * credentials from the command environment; the wrapper refuses to start a
 * replay runtime when the launcher is missing.
 */
export const REPLAY_SANDBOX_WORKSPACE_ENV = 'KILO_REPLAY_WORKSPACE';
export const REPLAY_SANDBOX_SHELL_ENV = 'KILO_REPLAY_SHELL';
export const REPLAY_SANDBOX_SHELL_INSTALL_NAME = 'kilo-replay-shell';
