import { GIT_CREDENTIAL_HELPER, GIT_SIGNING_HELPER } from './runtime-distribution';
import { BITBUCKET_REVIEW_TARGET_ENV } from './bitbucket-review-target';

export const PNPM_STORE_DIR = '/var/cache/kilo/pnpm-store';
export const PNPM_STORE_ENV_VAR = 'pnpm_config_store_dir';

/**
 * Launch-env gate that makes a session's HEAD-read timeout report the specific
 * `commit_read_timeout` subtype on both wire sources. Absent or not exactly `1`
 * keeps the legacy `workspace_setup_unknown` value, so a fleet that has not yet
 * deployed the compatible readers never sees the new value. This is the one
 * in-service owner of the name and the predicate, shared by the Worker launch
 * env and the wrapper.
 */
export const CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE_ENV =
  'CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE';

/** The one commit-read gate read, shared by the launch env and the wrapper. */
export function commitReadTimeoutSubtypeEnabled(env: Record<string, string | undefined>): boolean {
  return env[CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE_ENV] === '1';
}

/**
 * Workload cgroup environment the launch and wrapper share: the cgroup path
 * gate, the memory limit override, and the memory reserve override. This is
 * the one owner of the names and of the runtime-bootstrap inherited allowlist.
 */
export const CONTROL_WORKLOAD_CGROUP_ENV = 'CONTROL_WORKLOAD_CGROUP';
export const CONTROL_WORKLOAD_LIMIT_MB_ENV = 'CONTROL_WORKLOAD_LIMIT_MB';
export const CONTROL_WORKLOAD_RESERVE_MB_ENV = 'CONTROL_WORKLOAD_RESERVE_MB';
export const CONTROL_WORKLOAD_ENV_VARS = [
  CONTROL_WORKLOAD_CGROUP_ENV,
  CONTROL_WORKLOAD_LIMIT_MB_ENV,
  CONTROL_WORKLOAD_RESERVE_MB_ENV,
] as const;

/**
 * Git configuration the platform pins for every sandbox: a read-only credential
 * helper that redeems Kilo capabilities at the outbound interceptor.
 *
 * Spread *after* user-supplied env vars in the runtime environment so these
 * values always win.
 *
 * `GIT_CONFIG_VALUE_0` is the helper's real install path from
 * `runtime-distribution.ts`, the single owner of the image layout; Dockerfiles
 * copy the helper there and symlink `GIT_CREDENTIAL_HELPER.linkPath`.
 */
export const SYSTEM_GIT_CONFIG_ENV = {
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'credential.helper',
  GIT_CONFIG_VALUE_0: GIT_CREDENTIAL_HELPER.realPath,
  GIT_CONFIG_KEY_1: 'credential.useHttpPath',
  GIT_CONFIG_VALUE_1: 'false',
} as const;

/**
 * Personal commit signing as the wrapper receives it: the verified public key of
 * the signing identity, the noreply committer address GitHub verifies, and the
 * facade endpoint the shim calls. All three are non-secret.
 */
export type GitSigningEnvironment = {
  publicKey: string;
  email: string;
  signUrl: string;
};

export const GIT_COMMITTER_EMAIL_ENV = 'GIT_COMMITTER_EMAIL';
export const KILO_GIT_SIGN_URL_ENV = 'KILO_GIT_SIGN_URL';

/**
 * The pinned Git configuration of one runtime. Without personal signing it is
 * the platform credential helper alone. With it, Git signs every commit through
 * `GIT_SIGNING_HELPER`, using the identity the Worker authorized for this
 * workspace. Spread last so caller-supplied values cannot displace it.
 */
export function buildSystemGitConfigEnv(
  signing: GitSigningEnvironment | undefined
): Record<string, string> {
  if (signing === undefined) return { ...SYSTEM_GIT_CONFIG_ENV };
  return {
    ...SYSTEM_GIT_CONFIG_ENV,
    GIT_CONFIG_COUNT: '6',
    GIT_CONFIG_KEY_2: 'gpg.format',
    GIT_CONFIG_VALUE_2: 'ssh',
    GIT_CONFIG_KEY_3: 'user.signingkey',
    GIT_CONFIG_VALUE_3: `key::${signing.publicKey}`,
    GIT_CONFIG_KEY_4: 'commit.gpgsign',
    GIT_CONFIG_VALUE_4: 'true',
    GIT_CONFIG_KEY_5: 'gpg.ssh.program',
    GIT_CONFIG_VALUE_5: GIT_SIGNING_HELPER.realPath,
    [GIT_COMMITTER_EMAIL_ENV]: signing.email,
    [KILO_GIT_SIGN_URL_ENV]: signing.signUrl,
  };
}

/** True when the runtime environment names a personal signing endpoint. */
export function gitSigningEnvironmentActive(env: Record<string, string | undefined>): boolean {
  const url = env[KILO_GIT_SIGN_URL_ENV];
  return typeof url === 'string' && url.length > 0;
}

/**
 * The override of the pinned Git configuration above for the environment
 * builder's processes. A session answers every repository of a host with one
 * alias, so `credential.useHttpPath` stays `false`. The environment builder
 * and a multi-root reconciliation hold a real token for each repository and
 * write one path-qualified record for each in a private home, so their
 * multi-repository processes ask Git for the request path. Spread this after
 * `SYSTEM_GIT_CONFIG_ENV`, and only for those processes, so the pinned value
 * still wins everywhere else.
 */
export const MULTI_MEMBER_GIT_CREDENTIAL_ENV = {
  GIT_CONFIG_VALUE_1: 'true',
} as const;

const SYSTEM_GIT_CONFIG_KEYS: ReadonlySet<string> = new Set(Object.keys(SYSTEM_GIT_CONFIG_ENV));

/**
 * True for a `GIT_CONFIG_*` env var that never reaches the sandbox because the
 * platform owns git's configuration.
 *
 * `GIT_CONFIG_GLOBAL` / `GIT_CONFIG_SYSTEM` point git at a config file whose
 * `credential.helper` entries are read *before* the enumerated slots above, and
 * `GIT_CONFIG_PARAMETERS` is applied last, where an empty `credential.helper=`
 * resets every helper ahead of it. Either would displace the pinned helper. The
 * slots the platform sets itself are kept — `SYSTEM_GIT_CONFIG_ENV`
 * is spread last, so a user-supplied `GIT_CONFIG_KEY_<n>` beyond
 * `GIT_CONFIG_COUNT` is inert anyway; dropping it keeps the sandbox environment
 * a faithful reflection of the profile it was built from.
 */
export function isStrippedGitConfigEnvVar(key: string): boolean {
  return key.startsWith('GIT_CONFIG_') && !SYSTEM_GIT_CONFIG_KEYS.has(key);
}

export const CONTROL_RUNTIME_RESERVED_ENV_VARS = [
  'KILO_RUNTIME_CLI_PATH',
  'KILO_RUNTIME_HARNESS',
  'CLOUD_AGENT_SENTRY_DSN',
  'CLOUD_AGENT_SENTRY_ENVIRONMENT',
  'SANDBOX_CONTROL_CREDENTIAL',
  'SANDBOX_CONTROL_URL',
  'PROVIDER_INSTANCE_ID',
  'CONTROL_LOG_UPLOAD_URL',
  'CONTROL_LOG_UPLOAD_GRANT',
  'CONTROL_WRAPPER_INSTANCE_ID',
  'SANDBOX_TRANSFER_URL',
  'SANDBOX_TRANSFER_GRANT',
  // Launch-owned reader gate; the platform sets it, never a profile.
  CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE_ENV,
] as const;

/**
 * Session-identity names the platform sets itself.
 */
export const SESSION_RESERVED_ENV_VARS = [
  'HOME',
  'SESSION_ID',
  'SESSION_HOME',
  PNPM_STORE_ENV_VAR,
  BITBUCKET_REVIEW_TARGET_ENV,
] as const;

/**
 * Every name the platform sets: the session-identity names above and the
 * control-runtime names.
 */
export const RESERVED_ENV_VARS = [
  ...SESSION_RESERVED_ENV_VARS,
  ...CONTROL_RUNTIME_RESERVED_ENV_VARS,
] as const;

export const RESERVED_ENV_VARS_MESSAGE = `Cannot set reserved environment variables: ${RESERVED_ENV_VARS.join(', ')}. These are managed by the system.`;

/** The first reserved name among `names`, or `undefined` when none is reserved. */
export function findReservedEnvVarName(names: Iterable<string>): string | undefined {
  const reserved = new Set<string>(RESERVED_ENV_VARS);
  for (const name of names) if (reserved.has(name)) return name;
  return undefined;
}

/**
 * Cap on the profile environment an attach payload may carry. Mirrors
 * `Limits.MAX_ENV_VARS` in `../schema.ts`, which the wrapper cannot import:
 * that module reaches the Worker's Durable Object types, which the wrapper's
 * program does not declare. `src/reserved-env-vars.test.ts` holds the two
 * equal.
 */
export const MAX_PROFILE_ENV_VARS = 50;

/**
 * Credential names a prepared attach env adds beside the profile env: every
 * `ISSUED_CREDENTIAL_ENV_KEYS` entry that is not reserved. Mirrored here for
 * the same reason as `MAX_PROFILE_ENV_VARS`; `src/reserved-env-vars.test.ts`
 * holds this count equal to that list.
 */
const PLATFORM_ATTACH_ENV_KEY_COUNT = 14;

/**
 * Cap on an attach env once the credential preparation has added its keys. The
 * producer starts from the profile env plus `KILOCODE_TOKEN` and adds the
 * credential names above, so this is the largest frame the platform emits.
 */
export const MAX_ATTACH_ENV_KEYS = MAX_PROFILE_ENV_VARS + PLATFORM_ATTACH_ENV_KEY_COUNT;

/**
 * Prefixes the sandbox runtime owns. `buildWorktreeKiloEnvironment` drops them
 * from what reaches the Kilo process, and the profile package mirrors them for
 * write-time rejection because it cannot import from this service.
 */
export const RESERVED_ENV_VAR_PREFIXES = ['XDG_', 'KILO', 'OPENCODE'] as const;
export const CLOUD_WEB_SEARCH_DISABLED_ENV = 'KILO_CLOUD_WEB_SEARCH_DISABLED';
export const CLOUD_WEB_SEARCH_PROVIDER_ENV = 'KILO_CLOUD_WEB_SEARCH_PROVIDER';

/**
 * Root of the directory-keyed homes (plan "Builder and session home"). A
 * `worktree` runtime allocation keys HOME by directory alone under this root,
 * so an environment builder and every session of an isolated sandbox share the
 * one home of `/workspace/app`, and caches its setup wrote there are reused.
 * `/tmp` is not used: setup scripts clear it and `TMPDIR` would move it.
 */
export const CONTROL_HOME_ROOT = '/home';

/**
 * Directory name, under the OS temporary directory, of the per-scope homes of
 * allocations that predate directory-keyed homes. Those allocations keep it for
 * their lifetime; the log uploader reads both roots while they exist.
 */
export const LEGACY_CONTROL_HOME_DIR_NAME = 'kilo-worktrees';

/** Runtime-owned Git credentials never belong in prepared environment archives. */
export const CONTROL_GIT_CREDENTIAL_RECORD_PATH = '.local/share/kilo/cloud-agent/git-credentials';
export const HOME_CREDENTIAL_FILES = ['.git-credentials', '.config/git/credentials'] as const;
