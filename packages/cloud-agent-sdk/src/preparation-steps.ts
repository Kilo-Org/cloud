/**
 * Canonical preparation step contract shared by the SDK and the web and mobile
 * clients.
 *
 * `PREPARING_STEPS` values and order are wire-compatible with the preparation
 * progress events persisted by the control plane; treat additions as additive
 * and never reorder existing entries. The service's wrapper-shared protocol
 * keeps an identical copy because the isolated wrapper bundle cannot resolve a
 * workspace package; its parity test holds the two equal.
 */
export const PREPARING_STEPS = [
  'disk_check',
  'workspace_setup',
  'cloning',
  'branch',
  'devcontainer_setup',
  'setup_commands',
  'session_setup_commands',
  'start_commands',
  'workspace_restore',
  'workspace_backup',
  'sandbox_provision',
  'environment_snapshot',
  'sandbox_boot',
  'snapshot_fallback',
  'kilo_server',
  'kilo_session',
  'workspace_reset',
  'restore_incomplete',
  'ready',
  'failed',
] as const;

export type PreparingStep = (typeof PREPARING_STEPS)[number];

/**
 * Named preparation step keys, so consumers of specific phases do not repeat
 * string literals that can drift between the service and the clients.
 */
export const PREPARATION_STEP_KEYS = {
  diskCheck: 'disk_check',
  workspaceSetup: 'workspace_setup',
  cloning: 'cloning',
  branch: 'branch',
  devcontainerSetup: 'devcontainer_setup',
  setupCommands: 'setup_commands',
  sessionSetupCommands: 'session_setup_commands',
  startCommands: 'start_commands',
  workspaceRestore: 'workspace_restore',
  workspaceBackup: 'workspace_backup',
  sandboxProvision: 'sandbox_provision',
  environmentSnapshot: 'environment_snapshot',
  sandboxBoot: 'sandbox_boot',
  kiloServer: 'kilo_server',
  snapshotFallback: 'snapshot_fallback',
  kiloSession: 'kilo_session',
  workspaceReset: 'workspace_reset',
  restoreIncomplete: 'restore_incomplete',
  ready: 'ready',
  failed: 'failed',
} as const satisfies Record<string, PreparingStep>;

export type PreparationStepKey = (typeof PREPARATION_STEP_KEYS)[keyof typeof PREPARATION_STEP_KEYS];

/**
 * Non-fatal session setup and start command phases. Build commands are absent:
 * a failed build command fails its phase and the preparation attempt, whereas
 * these two report failed commands as separate rows while the phase completes.
 * Keys map to the command kind surfaced to clients.
 */
export const NON_FATAL_COMMAND_PHASE_KINDS = {
  session_setup_commands: 'session_setup',
  start_commands: 'start',
} as const satisfies Partial<Record<PreparingStep, string>>;

export type NonFatalCommandPhaseKind =
  (typeof NON_FATAL_COMMAND_PHASE_KINDS)[keyof typeof NON_FATAL_COMMAND_PHASE_KINDS];

export function nonFatalCommandPhaseKind(key: string): NonFatalCommandPhaseKind | undefined {
  return Object.hasOwn(NON_FATAL_COMMAND_PHASE_KINDS, key)
    ? NON_FATAL_COMMAND_PHASE_KINDS[key as keyof typeof NON_FATAL_COMMAND_PHASE_KINDS]
    : undefined;
}

export function isNonFatalCommandPhaseKey(key: string): boolean {
  return Object.hasOwn(NON_FATAL_COMMAND_PHASE_KINDS, key);
}

/**
 * Canonical display labels for preparation command kinds. Surfaces that render
 * or parse command failure sentences share this contract so their copy cannot
 * drift; the isolated wrapper keeps a mirror guarded by the preparation parity
 * test.
 */
export const SETUP_COMMAND_LABELS = {
  build: 'Build command',
  session_setup: 'Session setup command',
  start: 'Start command',
} as const;

export type SetupCommandKind = keyof typeof SETUP_COMMAND_LABELS;

export const SETUP_COMMAND_FALLBACK_LABEL = 'Setup command';

export function setupCommandLabel(kind: SetupCommandKind | undefined): string {
  return kind === undefined ? SETUP_COMMAND_FALLBACK_LABEL : SETUP_COMMAND_LABELS[kind];
}
