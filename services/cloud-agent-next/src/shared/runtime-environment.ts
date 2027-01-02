import { GIT_CREDENTIAL_HELPER, GIT_SIGNING_HELPER } from './runtime-distribution';
import { BITBUCKET_REVIEW_TARGET_ENV } from './bitbucket-review-target';

/**
 * Largest serialized Kilo CLI config passed through `KILO_CONFIG_CONTENT` and
 * `OPENCODE_CONFIG_CONTENT`. Linux `execve` rejects an environment string
 * longer than MAX_ARG_STRLEN (131,072 bytes including `NAME=` and the NUL), so
 * 120 KiB leaves headroom for the variable name and the rest of the launch
 * environment.
 */
export const MAX_KILO_CONFIG_BYTES = 120 * 1024;
export const MAX_KILO_CONFIG_FILE_BYTES = 1024 * 1024;

export type KiloRuntimeConfig = Record<string, unknown>;
export type KiloRuntimeInput = { env: Record<string, string>; config: KiloRuntimeConfig };

export const PNPM_STORE_DIR = '/var/cache/kilo/pnpm-store';
export const PNPM_STORE_ENV_VAR = 'pnpm_config_store_dir';

/**
 * CA-bundle variables that replace the default trust store, so each must point
 * to the full system bundle.
 */
export const CA_BUNDLE_ENV_VARS = [
  'SSL_CERT_FILE',
  'GIT_SSL_CAINFO',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
] as const;

/** CA trust and proxy-bypass names a process needs to reach egress. */
export const NETWORK_TRUST_ENV_VARS = [
  'NODE_EXTRA_CA_CERTS',
  ...CA_BUNDLE_ENV_VARS,
  'SSL_CERT_DIR',
  'NO_PROXY',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
] as const;

export const PROXY_ENV_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'] as const;

/** The complete inherited network environment: trust names and proxies. */
export const NETWORK_ENV_VARS = [...NETWORK_TRUST_ENV_VARS, ...PROXY_ENV_VARS] as const;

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
  return (
    key === 'GIT_CONFIG' || (key.startsWith('GIT_CONFIG_') && !SYSTEM_GIT_CONFIG_KEYS.has(key))
  );
}

/**
 * Git repository-selection and object-store overrides. A caller-supplied value
 * redirects Git commands away from the prepared worktree, so the runtime and
 * every hardened Git executor drop them.
 */
export const REPOSITORY_SELECTION_GIT_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_EXEC_PATH',
  'GIT_PREFIX',
  'GIT_NAMESPACE',
  'GIT_TEMPLATE_DIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_SHALLOW_FILE',
] as const;

const REPOSITORY_SELECTION_GIT_ENV_VAR_SET: ReadonlySet<string> = new Set(
  REPOSITORY_SELECTION_GIT_ENV_VARS
);

/** True for a Git variable that redirects repository selection away from the worktree. */
export function isStrippedRepositorySelectionGitEnvVar(name: string): boolean {
  return REPOSITORY_SELECTION_GIT_ENV_VAR_SET.has(name);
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
 * Runtime-loader, interpreter-startup, and shell-hook variables that can inject
 * code or hijack command resolution inside privileged wrapper children (such as
 * `kilo serve`, the pre-placement cgroup gate, and setup runners).
 */
export const EXECUTION_RESERVED_ENV_VARS = [
  'BUN_OPTIONS',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'LD_DEBUG',
  'LD_DYNAMIC_WEAK',
  'LD_ORIGIN_PATH',
  'LD_PROFILE',
  'ENV',
  'BASH_ENV',
  'PROMPT_COMMAND',
  'IFS',
  'CDPATH',
  'SHELLOPTS',
  'BASHOPTS',
  'ZDOTDIR',
  'PYTHONSTARTUP',
  'PERL5OPT',
  'RUBYOPT',
  'GCONV_PATH',
  'SHINIT',
  'PS4',
  'FPATH',
  'GLOBIGNORE',
  'PATH',
] as const;

/** Prefixes for dynamic-linker and exported-function injection variables. */
export const EXECUTION_RESERVED_ENV_VAR_PREFIXES = ['LD_', 'DYLD_', 'BASH_FUNC_'] as const;

/**
 * Every name the platform owns or refuses from user profiles: session-identity
 * names, control-runtime names, and execution-hijacking loader/shell names.
 */
export const RESERVED_ENV_VARS = [
  ...SESSION_RESERVED_ENV_VARS,
  ...CONTROL_RUNTIME_RESERVED_ENV_VARS,
  ...EXECUTION_RESERVED_ENV_VARS,
] as const;

export const RESERVED_ENV_VARS_MESSAGE = `Cannot set reserved environment variables: ${RESERVED_ENV_VARS.join(', ')}. These are managed by the system.`;

const RESERVED_ENV_VAR_SET: ReadonlySet<string> = new Set(RESERVED_ENV_VARS);
const PLATFORM_INHERITED_ENV_VARS: Readonly<Record<string, true>> = {
  PATH: true,
  NODE_EXTRA_CA_CERTS: true,
};

/** The first reserved name among `names`, or `undefined` when none is reserved. */
export function findReservedEnvVarName(names: Iterable<string>): string | undefined {
  for (const name of names) {
    if (
      RESERVED_ENV_VAR_SET.has(name) ||
      EXECUTION_RESERVED_ENV_VAR_PREFIXES.some(prefix => name.startsWith(prefix))
    ) {
      return name;
    }
  }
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
export const RESERVED_ENV_VAR_PREFIXES = [
  'XDG_',
  'KILO',
  'OPENCODE',
  ...EXECUTION_RESERVED_ENV_VAR_PREFIXES,
] as const;

/** True when a user-supplied environment variable name is reserved by the platform. */
export function isReservedProfileEnvVar(name: string): boolean {
  return (
    RESERVED_ENV_VAR_SET.has(name) ||
    RESERVED_ENV_VAR_PREFIXES.some(prefix => name.startsWith(prefix))
  );
}

/**
 * True when an inherited wrapper process environment variable must not be
 * forwarded into child runtimes. Container-owned `PATH` and
 * `NODE_EXTRA_CA_CERTS` stay available from the inherited environment while
 * remaining blocked from user profiles.
 */
export function isStrippedInheritedEnvVar(name: string): boolean {
  if (Object.hasOwn(PLATFORM_INHERITED_ENV_VARS, name)) return false;
  return isReservedProfileEnvVar(name);
}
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

/** Canonical Basic credential username per managed Git provider. */
export const GIT_CREDENTIAL_USERNAMES = {
  github: 'x-access-token',
  gitlab: 'oauth2',
  bitbucket: 'x-token-auth',
} as const;
export type GitCredentialPlatform = keyof typeof GIT_CREDENTIAL_USERNAMES;

export function gitCredentialUsername(platform: GitCredentialPlatform | undefined): string {
  return GIT_CREDENTIAL_USERNAMES[platform ?? 'github'];
}
