import { REPLAY_SANDBOX_SHELL_INSTALL_NAME } from './replay-sandbox.js';

export const RUNTIME_DISTRIBUTION = {
  nodeMajor: '24',
  bun: '1.4.4',
  pnpm: '12.14.0',
  glab: '1.124.0',
  gh: '2.103.3',
  ghStack: '0.3.0',
  ghStackSha256: '957e822cfa7e435cd84a297cd96c419b58e51e3ac58be249762c24bd9e45099b',
} as const;

/**
 * `gh` discovers extensions under `$XDG_DATA_HOME/gh/extensions` by the
 * directory name, with the executable inside carrying the same name. The
 * binary is baked outside the runtime HOME (which is per-worktree and starts
 * empty) and symlinked into the runtime HOME at session preparation.
 */
export const GH_STACK_EXTENSION_NAME = 'gh-stack';
export const GH_STACK_EXTENSIONS_ROOT = '/usr/local/lib/gh-extensions';
export const GH_STACK_EXTENSION_PATH = `${GH_STACK_EXTENSIONS_ROOT}/${GH_STACK_EXTENSION_NAME}`;
export const GH_STACK_INSTALL_PATH = `${GH_STACK_EXTENSION_PATH}/${GH_STACK_EXTENSION_NAME}`;

export type WrapperBundle = {
  readonly entry: string;
  readonly distName: string;
  readonly installName: string;
  readonly executable: boolean;
};

export const WRAPPER_BUNDLES: readonly WrapperBundle[] = [
  {
    entry: 'src/restore-session.ts',
    distName: 'restore-session.js',
    installName: 'kilo-restore-session.js',
    executable: false,
  },
  {
    entry: 'src/bitbucket-review-cli.ts',
    distName: 'bb',
    installName: 'bb',
    executable: true,
  },
  {
    entry: 'src/github-review-publish-mcp.ts',
    distName: 'github-review-publish-mcp',
    installName: 'github-review-publish-mcp',
    executable: true,
  },
  {
    entry: 'src/eval-review-capture-mcp.ts',
    distName: 'eval-review-capture-mcp',
    installName: 'eval-review-capture-mcp',
    executable: true,
  },
  {
    entry: 'src/replay-sandbox-shell.ts',
    distName: 'replay-sandbox-shell',
    installName: REPLAY_SANDBOX_SHELL_INSTALL_NAME,
    executable: true,
  },
  {
    entry: 'src/control-plane/main.ts',
    distName: 'control-plane-wrapper.js',
    installName: 'kilocode-control-plane-wrapper.js',
    executable: false,
  },
  {
    entry: 'src/environment-builder/main.ts',
    distName: 'environment-builder.js',
    installName: 'kilocode-environment-builder.js',
    executable: false,
  },
];

/**
 * The Bun binary that runs a bundle as a container's main process. It is an
 * absolute path so the main-process identity check can match `/proc/1/cmdline`
 * exactly; both images install Bun there.
 */
export const RUNTIME_BUN_PATH = '/usr/local/bin/bun';

export const CONTROL_PLANE_SUPERVISOR = {
  wrapperPath: 'control-plane-supervisor.sh',
  installName: 'kilocode-control-plane-supervisor.sh',
} as const;

export const GIT_CREDENTIAL_HELPER = {
  packagePath: 'scripts/kilo-git-credential',
  installName: 'kilo-git-credential',
  realPath: '/opt/kilo-cloud/kilo-git-credential',
  linkPath: '/usr/local/bin/kilo-git-credential',
} as const;

/**
 * The `gpg.ssh.program` shim that asks the Worker facade to sign a commit with
 * the user's personal key. It reads the endpoint and the runtime handle from the
 * environment, so no bearer file is written into the workspace HOME.
 */
export const GIT_SIGNING_HELPER = {
  packagePath: 'scripts/kilo-git-sign',
  installName: 'kilo-git-sign',
  realPath: '/opt/kilo-cloud/kilo-git-sign',
  linkPath: '/usr/local/bin/kilo-git-sign',
} as const;

export const RUNTIME_INSTALL_DIR = '/usr/local/bin';
/** The bootstrap starts the supervisor, and so Kilo, with only this `PATH`. */
export const RUNTIME_PROCESS_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
export const RUNTIME_RESERVED_ROOT = '/opt/kilo-cloud';
/** The sandbox-owned directory the control wrapper and environment builder write logs in. */
export const SANDBOX_LOG_DIRECTORY = `${RUNTIME_RESERVED_ROOT}/logs`;
export const CONTROL_WRAPPER_LOG_PATH = `${SANDBOX_LOG_DIRECTORY}/kilocode-control-wrapper.log`;

export function runtimeInstallPath(installName: string): string {
  return `${RUNTIME_INSTALL_DIR}/${installName}`;
}

/** Replay-only shell launcher that enforces the workspace execution boundary. */
export const REPLAY_SANDBOX_SHELL_PATH = runtimeInstallPath(REPLAY_SANDBOX_SHELL_INSTALL_NAME);

export function wrapperBundle(entry: string): WrapperBundle {
  const bundle = WRAPPER_BUNDLES.find(item => item.entry === entry);
  if (!bundle) throw new Error(`unknown wrapper bundle: ${entry}`);
  return bundle;
}

/**
 * Commands every runtime base (such as the Cloudflare runtime-free image) must
 * resolve on `RUNTIME_PROCESS_PATH`. The downloaded release
 * adds `kilo`; no base carries it.
 */
export const BASE_REQUIRED_BINARIES = [
  'bun',
  'node',
  'npm',
  'npx',
  'pnpm',
  'git',
  'git-lfs',
  'gh',
  'glab',
  'rg',
  // Personal commit signing delegates non-signing invocations to the real tool.
  'ssh-keygen',
] as const;

/** The bootstrap owns this value. User or profile env must not select the runtime. */
export function selectedRuntimeCli(env: Record<string, string | undefined>): string {
  const selected = env.KILO_RUNTIME_CLI_PATH;
  if (selected === undefined) return 'kilo';
  if (
    !selected.startsWith(`${RUNTIME_RESERVED_ROOT}/cli/`) ||
    selected.includes('\0') ||
    selected.includes('\r') ||
    selected.includes('\n') ||
    selected
      .slice(1)
      .split('/')
      .some(part => !part || part === '.' || part === '..')
  )
    throw new Error('Invalid selected runtime CLI');
  return selected;
}
