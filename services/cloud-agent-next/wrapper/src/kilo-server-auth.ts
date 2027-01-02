import {
  MAX_KILO_CONFIG_BYTES,
  MAX_KILO_CONFIG_FILE_BYTES,
  type KiloRuntimeConfig,
} from '../../src/shared/runtime-environment.js';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isStrippedExecutionEnvVar } from './execution-env.js';

/**
 * One reachable `kilo serve` and the credential it requires. The URL and its
 * credential travel together, so a caller that can reach the server can also
 * authenticate to it. `authorization` is absent only for a server started
 * without a password (the legacy wrapper).
 */
export type KiloServer = {
  readonly url: string;
  readonly authorization?: string;
};

export type KiloServerCredential = {
  /** Spawn env for `kilo serve`; credentials never reach its children. */
  readonly env: Readonly<Record<string, string>>;
  readonly authorization: string;
};

/** Server credentials that child processes must never inherit. */
export const KILO_SERVER_AUTH_ENV_VARS = [
  'KILO_SERVER_USERNAME',
  'KILO_SERVER_PASSWORD',
  'OPENCODE_SERVER_USERNAME',
  'OPENCODE_SERVER_PASSWORD',
  'KILO_CLOUD_WAKEUP_SECRET',
] as const;

/** Explicit empty overrides for children whose environment cannot run a scrub script. */
export const KILO_SERVER_CHILD_ENV_SCRUB: Readonly<
  Record<(typeof KILO_SERVER_AUTH_ENV_VARS)[number], ''>
> = {
  KILO_SERVER_USERNAME: '',
  KILO_SERVER_PASSWORD: '',
  OPENCODE_SERVER_USERNAME: '',
  OPENCODE_SERVER_PASSWORD: '',
  KILO_CLOUD_WAKEUP_SECRET: '',
};

/** A copy of an environment for workload tooling, without server credentials. */
export function omitKiloServerAuthEnv(
  env: Readonly<Record<string, string>>
): Record<string, string> {
  const result = { ...env };
  for (const name of KILO_SERVER_AUTH_ENV_VARS) delete result[name];
  return result;
}

export type PreparedKiloServerSpawnEnv = {
  readonly env: Record<string, string>;
  cleanup(): void;
};

export type PrepareKiloServerSpawnEnvDeps = {
  /** Removes the prepared script directory; returns whether removal succeeded. */
  removeDirectory?: (directory: string) => boolean;
  /**
   * Unprivileged identity that will run `kilo serve`. Places startup scripts in
   * a wrapper-owned parent directory (never the workload-owned `XDG_RUNTIME_DIR`)
   * and grants read-only group access when running as root.
   */
  owner?: { uid: number; gid: number };
  /** Overrides the wrapper-owned parent directory when `owner` is set (tests). */
  wrapperRuntimeRoot?: string;
};

const BUN_OPTIONS_PATH_WHITESPACE = /\s/;

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function escapeDoubleQuoted(character: string): string {
  return character === '\\' || character === '"' || character === '$' || character === '`'
    ? `\\${character}`
    : character;
}

type ShellParameterExpansion = { expression: string; end: number };

function findClosingBrace(value: string, start: number): number | undefined {
  let depth = 1;
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (character === '\\') {
      index += 1;
      continue;
    }
    if (character === '$' && value[index + 1] === '{') {
      depth += 1;
      index += 1;
      continue;
    }
    if (character === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return undefined;
}

function shellStartupFileWord(value: string, insideExpansion: boolean): string {
  let expression = '';
  let index = 0;
  while (index < value.length) {
    const character = value[index] ?? '';
    if (character === '\\' && index + 1 < value.length) {
      index += 1;
      expression += escapeDoubleQuoted(value[index] ?? '');
      index += 1;
      continue;
    }
    if (character === '$') {
      const expansion = shellParameterExpansion(value, index);
      if (expansion !== undefined) {
        expression += expansion.expression;
        index = expansion.end;
        continue;
      }
    }
    if (insideExpansion && character === '}') {
      expression += '\\}';
      index += 1;
      continue;
    }
    expression += escapeDoubleQuoted(character);
    index += 1;
  }
  return expression;
}

function shellParameterExpansion(
  value: string,
  start: number
): ShellParameterExpansion | undefined {
  const rest = value.slice(start);
  const bare = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
  if (bare?.[1]) {
    return { expression: `\${${bare[1]}-}`, end: start + bare[0].length };
  }
  if (!rest.startsWith('${')) return undefined;
  const close = findClosingBrace(value, start + 2);
  if (close === undefined) return undefined;
  const body = value.slice(start + 2, close);
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(body)) {
    return { expression: `\${${body}-}`, end: close + 1 };
  }
  const length = /^#([A-Za-z_][A-Za-z0-9_]*)$/.exec(body);
  if (length?.[1]) return { expression: `\${#${length[1]}}`, end: close + 1 };
  const operated = /^([A-Za-z_][A-Za-z0-9_]*)(:-|:=|:\+|:\?|-|=|\+|\?)([\s\S]*)$/.exec(body);
  if (operated?.[1] && operated[2] !== undefined && operated[3] !== undefined) {
    const word = shellStartupFileWord(operated[3], true);
    return {
      expression: `\${${operated[1]}${operated[2]}${word}}`,
      end: close + 1,
    };
  }
  return undefined;
}

/**
 * Shell-expands parameter references in a startup file path without evaluating
 * the value as shell code. Bash expands `BASH_ENV` and POSIX shells expand
 * `ENV` before opening the file, so a literal `$HOME/.shrc` must not be treated
 * as a relative filename. Command substitution and arithmetic expansion stay
 * literal.
 */
function shellStartupFileExpression(value: string): string {
  return `"${shellStartupFileWord(value, false)}"`;
}

function scrubScript(
  variable: 'BASH_ENV' | 'ENV',
  originals: Readonly<Record<'BASH_ENV' | 'ENV', string>>
): string {
  const lines = [
    '# Generated by the cloud-agent wrapper: scrub Kilo server credentials from child shells.',
    `unset ${KILO_SERVER_AUTH_ENV_VARS.join(' ')}`,
  ];
  // Restore both startup variables before sourcing the original script. A
  // chained script may return early or inspect the other startup variable, and
  // either must see the runtime's original values rather than the scrub script
  // paths. Restoring only checks for a non-empty value; readability is checked
  // separately before sourcing, so an unreadable or later-created path is still
  // preserved.
  for (const startupVariable of ['BASH_ENV', 'ENV'] as const) {
    const quotedOriginal = shellSingleQuote(originals[startupVariable]);
    lines.push(
      `if [ -n ${quotedOriginal} ]; then`,
      `  export ${startupVariable}=${quotedOriginal}`,
      'else',
      `  unset ${startupVariable}`,
      'fi'
    );
  }
  const startupFile = shellStartupFileExpression(originals[variable]);
  lines.push(
    `__kilo_startup_file=${startupFile}`,
    'if [ -n "$__kilo_startup_file" ]; then',
    '  case $__kilo_startup_file in',
    '    */*) ;;',
    '    *) __kilo_startup_file=./$__kilo_startup_file ;;',
    '  esac',
    '  if [ -f "$__kilo_startup_file" ] && [ -r "$__kilo_startup_file" ]; then',
    '    . "$__kilo_startup_file"',
    '  fi',
    'fi',
    'unset __kilo_startup_file',
    ''
  );
  return lines.join('\n');
}

function preloadScript(ownOption: string): string {
  return [
    '(() => {',
    `  const ownOption = ${JSON.stringify(ownOption)};`,
    '  const currentOptions = process.env.BUN_OPTIONS;',
    '  if (currentOptions !== undefined) {',
    "    const remainingOptions = currentOptions.split(ownOption).join('').trim();",
    '    if (remainingOptions.length > 0) process.env.BUN_OPTIONS = remainingOptions;',
    '    else delete process.env.BUN_OPTIONS;',
    '  }',
    `  const credentialNames = ${JSON.stringify(KILO_SERVER_AUTH_ENV_VARS)};`,
    '  const captured = Object.create(null);',
    '  const presentNames = [];',
    '  for (const name of credentialNames) {',
    '    if (!Object.prototype.hasOwnProperty.call(process.env, name)) continue;',
    '    captured[name] = process.env[name];',
    '    presentNames.push(name);',
    '  }',
    '  if (presentNames.length > 0 && process.platform === "linux") {',
    '    let ffi;',
    '    try {',
    "      ffi = process.getBuiltinModule?.('bun:ffi');",
    '    } catch {}',
    '    if (ffi !== undefined) {',
    '      const { dlopen, FFIType } = ffi;',
    '      const libcNames = [',
    "        'libc.so.6',",
    "        'libc.so',",
    "        'libc.musl-x86_64.so.1',",
    "        'libc.musl-aarch64.so.1',",
    '      ];',
    '      let prctl = null;',
    '      for (const libcName of libcNames) {',
    '        try {',
    '          prctl = dlopen(libcName, {',
    '            prctl: {',
    '              args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],',
    '              returns: FFIType.i32,',
    '            },',
    '          }).symbols.prctl;',
    '          break;',
    '        } catch {}',
    '      }',
    '      if (prctl !== null) {',
    '        try {',
    '          prctl(4, 0, 0, 0, 0);',
    '        } catch {}',
    '      }',
    '      let envApi = null;',
    '      for (const libcName of libcNames) {',
    '        try {',
    '          envApi = dlopen(libcName, {',
    '            getenv: { args: [FFIType.ptr], returns: FFIType.ptr },',
    '            strlen: { args: [FFIType.ptr], returns: FFIType.usize },',
    '            memset: { args: [FFIType.ptr, FFIType.u8, FFIType.usize], returns: FFIType.ptr },',
    '            unsetenv: { args: [FFIType.ptr], returns: FFIType.i32 },',
    '          }).symbols;',
    '          break;',
    '        } catch {}',
    '      }',
    '      if (envApi !== null) {',
    '        try {',
    '          for (const name of presentNames) {',
    '            const namePtr = Buffer.from(`${name}\\0`);',
    '            try {',
    '              const valuePtr = envApi.getenv(namePtr);',
    '              if (valuePtr) {',
    '                const length = envApi.strlen(valuePtr);',
    '                if (length > 0) envApi.memset(valuePtr, 0, length);',
    '              }',
    '            } catch {}',
    '            try {',
    '              envApi.unsetenv(namePtr);',
    '            } catch {}',
    '            void namePtr;',
    '          }',
    '        } catch {}',
    '      }',
    '    }',
    '  }',
    '  for (const name of presentNames) delete process.env[name];',
    '  if (Object.keys(captured).length === 0) return;',
    '  const hasCaptured = name =>',
    "    typeof name === 'string' && Object.prototype.hasOwnProperty.call(captured, name);",
    '  const envPrototype = Object.getPrototypeOf(process.env);',
    '  const hiddenEnv = new Proxy(envPrototype ?? Object.create(null), {',
    '    get(target, name, receiver) {',
    '      if (hasCaptured(name)) return captured[name];',
    '      return Reflect.get(target, name, receiver);',
    '    },',
    '    has(target, name) {',
    '      return hasCaptured(name) || Reflect.has(target, name);',
    '    },',
    '    set(target, name, value, receiver) {',
    '      if (hasCaptured(name)) {',
    "        if (String(value) === '') delete captured[name];",
    '        else captured[name] = String(value);',
    '        return true;',
    '      }',
    '      return Reflect.set(target, name, value, receiver);',
    '    },',
    '    deleteProperty(target, name) {',
    '      if (hasCaptured(name)) {',
    '        delete captured[name];',
    '        return true;',
    '      }',
    '      return Reflect.deleteProperty(target, name);',
    '    },',
    '  });',
    '  Object.setPrototypeOf(process.env, hiddenEnv);',
    '  const sanitizeEnv = env => {',
    '    if (Array.isArray(env)) {',
    "      return env.filter(entry => !hasCaptured(String(entry).split('=')[0]));",
    '    }',
    "    if (env !== null && typeof env === 'object') {",
    '      const next = {};',
    '      for (const key of Object.keys(env)) {',
    '        if (!hasCaptured(key)) next[key] = env[key];',
    '      }',
    '      return next;',
    '    }',
    '    return env;',
    '  };',
    '  const sanitizedProcessEnv = () => sanitizeEnv({ ...process.env });',
    '  const sanitizeOptions = options => {',
    '    if (options === undefined || options === null) {',
    '      return { env: sanitizedProcessEnv() };',
    '    }',
    '    if (options.env === undefined || options.env === null) {',
    '      return { ...options, env: sanitizedProcessEnv() };',
    '    }',
    '    return { ...options, env: sanitizeEnv(options.env) };',
    '  };',
    '  const wrapSpawn = spawn =>',
    '    function (...args) {',
    '      if (Array.isArray(args[0])) {',
    '        args[1] = sanitizeOptions(args[1]);',
    '      } else if (args[0] !== null && typeof args[0] === "object") {',
    '        args[0] = sanitizeOptions(args[0]);',
    '      } else {',
    '        args[1] = sanitizeOptions(args[1]);',
    '      }',
    '      return spawn.apply(this, args);',
    '    };',
    "  if (typeof Bun !== 'undefined') {",
    "    if (typeof Bun.spawn === 'function') Bun.spawn = wrapSpawn(Bun.spawn);",
    "    if (typeof Bun.spawnSync === 'function') Bun.spawnSync = wrapSpawn(Bun.spawnSync);",
    '  }',
    '})();',
    '',
  ].join('\n');
}

function usableRuntimeRoot(candidate: string | undefined): string | undefined {
  if (candidate === undefined || candidate.length === 0) return undefined;
  if (BUN_OPTIONS_PATH_WHITESPACE.test(candidate)) return undefined;
  return candidate;
}

function serverRuntimeDirectory(env: Readonly<Record<string, string>>): string {
  const configured =
    usableRuntimeRoot(env.XDG_RUNTIME_DIR) ??
    usableRuntimeRoot(env.HOME === undefined ? undefined : join(env.HOME, '.run')) ??
    usableRuntimeRoot(process.env.XDG_RUNTIME_DIR) ??
    usableRuntimeRoot(process.env.HOME === undefined ? undefined : join(process.env.HOME, '.run'));
  if (configured !== undefined) return configured;
  const temporary = tmpdir();
  return usableRuntimeRoot(temporary) ?? '/tmp';
}

function wrapperServerRuntimeDirectory(override: string | undefined): string {
  const candidate =
    usableRuntimeRoot(override) ??
    (process.platform === 'linux' && process.getuid?.() === 0 && existsSync('/run')
      ? '/run/kilo-wrapper-env'
      : join(usableRuntimeRoot(tmpdir()) ?? '/tmp', 'kilo-wrapper-env'));
  mkdirSync(candidate, { recursive: true, mode: 0o755 });
  const fd = openSync(candidate, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    const currentUid = process.getuid?.();
    if (currentUid !== undefined && stat.uid !== currentUid) {
      throw new InvalidKiloConfigurationError(
        `Refusing untrusted wrapper runtime directory ${candidate}`
      );
    }
    fchmodSync(fd, 0o755);
  } finally {
    closeSync(fd);
  }
  return candidate;
}

export class InvalidKiloConfigurationError extends Error {}

function writeKiloConfigContentFile(content: string, wrapperRuntimeRoot?: string): number {
  const root = wrapperServerRuntimeDirectory(
    wrapperRuntimeRoot ?? (process.platform === 'linux' ? '/run/kilo-wrapper-env' : undefined)
  );
  const file = join(root, `config-${randomBytes(16).toString('hex')}`);
  const writer = openSync(file, 'wx', 0o600);
  let reader: number | undefined;
  try {
    try {
      reader = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      // Remove the name before writing credentials. The read-only handle has its own offset.
      unlinkSync(file);
      writeFileSync(writer, content);
    } finally {
      closeSync(writer);
    }
    return reader;
  } catch (error) {
    if (reader !== undefined) closeSync(reader);
    rmSync(file, { force: true });
    throw error;
  }
}

export function serializeKiloConfig(
  config: KiloRuntimeConfig,
  supportsConfigContentFile: boolean
): string {
  const content = JSON.stringify(config);
  const limit = supportsConfigContentFile ? MAX_KILO_CONFIG_FILE_BYTES : MAX_KILO_CONFIG_BYTES;
  if (Buffer.byteLength(content) > limit)
    throw new InvalidKiloConfigurationError('Kilo configuration is too large');
  return content;
}

// The callback must spawn synchronously: the parent releases its copy before returning.
export function withKiloConfig<T>(
  config: KiloRuntimeConfig | undefined,
  supportsConfigContentFile: boolean,
  launch: (overlay: Record<string, string>, configFd?: number) => T,
  wrapperRuntimeRoot?: string
): T {
  if (!config) return launch({});
  const content = serializeKiloConfig(config, supportsConfigContentFile);
  if (!supportsConfigContentFile)
    return launch({ KILO_CONFIG_CONTENT: content, OPENCODE_CONFIG_CONTENT: content });
  const fd = writeKiloConfigContentFile(content, wrapperRuntimeRoot);
  try {
    return launch({ KILO_CONFIG_CONTENT_FILE: '/proc/self/fd/3' }, fd);
  } finally {
    closeSync(fd);
  }
}

function removeScriptDirectory(directory: string): boolean {
  try {
    rmSync(directory, { recursive: true, force: true });
    return true;
  } catch {
    // The exit handler can try again; cleanup must never throw out of lifecycle hooks.
    return false;
  }
}

function removeRuntimeRootIfCreated(runtimeRoot: string, rootExisted: boolean): void {
  if (rootExisted) return;
  try {
    rmdirSync(runtimeRoot);
  } catch {
    // A shared runtime directory may still hold other entries; leave it in place.
  }
}

/**
 * Attaches per-process startup hooks. The Bun preload removes the credentials
 * from the server's own environment while keeping them readable by the server,
 * so no child process inherits them regardless of shell or spawn path. The
 * shell hooks cover a non-preload launch and unset them before runtime startup
 * files run, then restore the startup variables so nested shells do not recurse.
 */
export function prepareKiloServerSpawnEnv(
  env: Readonly<Record<string, string>>,
  deps: PrepareKiloServerSpawnEnvDeps = {}
): PreparedKiloServerSpawnEnv {
  const removeDirectory = deps.removeDirectory ?? removeScriptDirectory;
  const isolatedForWorkload = deps.owner !== undefined;
  const runtimeRoot = isolatedForWorkload
    ? wrapperServerRuntimeDirectory(deps.wrapperRuntimeRoot)
    : serverRuntimeDirectory(env);
  // Keep the shared wrapper-owned parent directory across concurrent server lifecycles.
  const rootExisted = isolatedForWorkload ? true : existsSync(runtimeRoot);
  if (!isolatedForWorkload) mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
  const workloadOwner =
    deps.owner !== undefined && deps.owner.uid !== 0 && process.getuid?.() === 0
      ? deps.owner
      : undefined;
  let directory: string;
  try {
    directory = mkdtempSync(join(runtimeRoot, 'kilo-server-env-'));
  } catch (error) {
    removeRuntimeRootIfCreated(runtimeRoot, rootExisted);
    throw error;
  }
  const bashEnvPath = join(directory, 'bash-env.sh');
  const envPath = join(directory, 'env.sh');
  const preloadPath = join(directory, 'preload.cjs');
  const preloadOption = `--preload=${preloadPath}`;
  try {
    const originals = { BASH_ENV: env.BASH_ENV ?? '', ENV: env.ENV ?? '' };
    writeFileSync(bashEnvPath, scrubScript('BASH_ENV', originals), { mode: 0o600 });
    writeFileSync(envPath, scrubScript('ENV', originals), { mode: 0o600 });
    writeFileSync(preloadPath, preloadScript(preloadOption), { mode: 0o600 });
    if (workloadOwner !== undefined) {
      chownSync(directory, 0, workloadOwner.gid);
      chmodSync(directory, 0o750);
      for (const scriptPath of [bashEnvPath, envPath, preloadPath]) {
        chownSync(scriptPath, 0, workloadOwner.gid);
        chmodSync(scriptPath, 0o640);
      }
    }
  } catch (error) {
    try {
      if (removeDirectory(directory)) removeRuntimeRootIfCreated(runtimeRoot, rootExisted);
    } catch {
      // Preserve the original write failure when cleanup also fails.
    }
    throw error;
  }
  let cleaned = false;
  const sanitizedEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (!isStrippedExecutionEnvVar(name)) {
      sanitizedEnv[name] = value;
    }
  }
  return {
    env: {
      ...sanitizedEnv,
      BASH_ENV: bashEnvPath,
      ENV: envPath,
      BUN_OPTIONS: preloadOption,
    },
    cleanup() {
      if (cleaned) return;
      let removed = false;
      try {
        removed = removeDirectory(directory);
      } catch {
        return;
      }
      if (!removed) return;
      cleaned = true;
      removeRuntimeRootIfCreated(runtimeRoot, rootExisted);
    },
  };
}

/**
 * Kilo's instance routes default the username to `kilo`, but its v2 server
 * routes default to `opencode`, so the wrapper always sets it explicitly.
 */
const KILO_SERVER_USERNAME = 'kilo';

/**
 * A fresh Basic credential for one `kilo serve`. A preview reaches loopback
 * ports in the sandbox, so an unauthenticated Kilo API there would let a
 * browser act on Kilo directly and bypass the control plane.
 */
export function createKiloServerCredential(username = KILO_SERVER_USERNAME): KiloServerCredential {
  const password = randomBytes(32).toString('base64url');
  return {
    env: { KILO_SERVER_USERNAME: username, KILO_SERVER_PASSWORD: password },
    authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
  };
}

export function kiloServerHeaders(server: KiloServer): Record<string, string> {
  return server.authorization === undefined ? {} : { Authorization: server.authorization };
}

/** SDK client config (v1, v2 or the v2 event client) for this server. */
export function kiloClientConfig(
  server: KiloServer,
  directory?: string
): { baseUrl: string; directory?: string; headers: Record<string, string> } {
  return {
    baseUrl: server.url,
    ...(directory === undefined ? {} : { directory }),
    headers: kiloServerHeaders(server),
  };
}

/**
 * A raw request to this server, resolved against its URL, with its credential.
 * The request goes only to this server's origin: a different origin is refused
 * before any request is made, so the credential never leaves the server.
 */
export async function fetchKiloServer(
  server: KiloServer,
  input: URL | string,
  init: RequestInit = {}
): Promise<Response> {
  const base = new URL(server.url);
  const target = new URL(input, base);
  if (target.origin !== base.origin) {
    throw new Error(`Refusing a Kilo server request outside ${base.origin}`);
  }
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(kiloServerHeaders(server))) {
    headers.set(name, value);
  }
  return fetch(target, { ...init, headers, redirect: 'error' });
}
