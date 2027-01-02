import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import {
  runtimeArtifactBaseKey,
  type ArtifactObjectStore,
} from '../src/sandbox-control/runtime-artifact-keys.js';
import { RUNTIME_BASE_ABI } from '../src/sandbox-control/runtime-release.js';
import { baseBinaryCheckScript } from '../src/shared/runtime-toolchain.js';
import { RUNTIME_DISTRIBUTION } from '../src/shared/runtime-distribution.js';
import { sha256 } from './runtime-publication.js';

export const RUNTIME_BASE_PLATFORM = RUNTIME_DISTRIBUTION.platform;
const [runtimeBaseOs = '', runtimeBaseArchitecture = ''] = RUNTIME_BASE_PLATFORM.split('/');
const inputLabel = 'io.kilo.runtime-base-input';
const digestReference = z
  .string()
  .regex(/^registry\.cloudflare\.com\/[a-f0-9]{32}\/kilo-runtime-base@sha256:[a-f0-9]{64}$/);
export const runtimeBaseSchema = z
  .object({
    format: z.literal(1),
    inputId: z.string().regex(/^[a-f0-9]{64}$/),
    platform: z.literal(RUNTIME_BASE_PLATFORM),
    abi: z.literal(RUNTIME_BASE_ABI),
    image: digestReference,
  })
  .strict();
export type RuntimeBase = z.infer<typeof runtimeBaseSchema>;

/** The runtime-free recipe currently has no COPY or ADD inputs. */
export async function runtimeBaseInputId(packageRoot: string): Promise<string> {
  const dockerfile = await fs.readFile(
    path.join(packageRoot, 'Dockerfile.containers.runtime-free')
  );
  if (/^\s*(?:COPY|ADD)\s/im.test(dockerfile.toString()))
    throw new Error('Declare and hash base context inputs before adding COPY or ADD');
  return sha256(
    Buffer.from(
      JSON.stringify({
        format: 1,
        platform: RUNTIME_BASE_PLATFORM,
        abi: RUNTIME_BASE_ABI,
        dockerfile: sha256(dockerfile),
        contextFiles: [],
      })
    )
  );
}

export function runRuntimeTool(
  command: string,
  args: string[],
  cwd: string,
  options?: { includeSafeDiagnostics?: boolean }
): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 20 * 60_000,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
  });
  // Do not include command arguments or child output in errors unless explicitly opted in for
  // credential-free verification commands (e.g. verifyRuntimeBase docker run).
  if (result.error || result.status !== 0) {
    if (options?.includeSafeDiagnostics) {
      const errorCode =
        result.error && 'code' in result.error && typeof result.error.code === 'string'
          ? result.error.code
          : undefined;
      const stderrTail = (result.stderr ?? '').trim().slice(-500);
      const parts = [
        `status=${String(result.status)}`,
        ...(result.signal ? [`signal=${result.signal}`] : []),
        ...(errorCode ? [`code=${errorCode}`] : []),
        ...(stderrTail ? [`stderr=${stderrTail}`] : []),
      ];
      throw new Error(`${command} runtime publication command failed (${parts.join(', ')})`);
    }
    throw new Error(command + ' runtime publication command failed');
  }
  return result.stdout.trim();
}

class RuntimeToolCancelledError extends Error {
  constructor(readonly signal: NodeJS.Signals) {
    super(`Runtime registry credential command interrupted by ${signal}`);
  }
}

type BoundedToolResult =
  | { ok: true; stdout: string }
  | { ok: false; code?: string; status: number | null; signal: NodeJS.Signals | null };

/** Runs a command in its own process group and terminates the whole group on timeout or cancellation. */
async function runBoundedTool(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
  input?: string
): Promise<BoundedToolResult> {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Interrupted');
  }
  const { promise, resolve, reject } = Promise.withResolvers<BoundedToolResult>();
  const child = spawn(command, args, {
    cwd,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
    detached: true,
  });
  let stdout = '';
  let settled = false;
  const killGroup = () => {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
          child.kill('SIGKILL');
        }
      }
    }
  };
  const settle = (result: BoundedToolResult) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    resolve(result);
  };
  const abortWith = (error: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    reject(error);
  };
  const onAbort = () => {
    killGroup();
    abortWith(signal.reason instanceof Error ? signal.reason : new Error('Interrupted'));
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    killGroup();
    settle({ ok: false, code: 'ETIMEDOUT', status: null, signal: 'SIGKILL' });
  }, timeoutMs);
  child.on('error', error => {
    killGroup();
    const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
    settle({ ok: false, ...(code === undefined ? {} : { code }), status: null, signal: null });
  });
  child.on('close', (code, exitSignal) => {
    if (code === 0) settle({ ok: true, stdout: stdout.trim() });
    else settle({ ok: false, status: code, signal: exitSignal });
  });
  if (!child.stdout || (input !== undefined && !child.stdin)) {
    killGroup();
    settle({ ok: false, status: null, signal: null });
    return await promise;
  }
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (stdout.length + chunk.length > 1024 * 1024) {
      killGroup();
      settle({ ok: false, code: 'ENOBUFS', status: null, signal: 'SIGKILL' });
      return;
    }
    stdout += chunk;
  });
  if (input !== undefined && child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  }
  return await promise;
}

/**
 * Runs in the image before publication: the base tools the bootstrap needs and
 * every required base command are present, and no runtime release is baked in.
 */
export function runtimeBaseCheckScript(): string {
  return [
    'test -x /usr/bin/flock; test -x /usr/local/bin/node; test -x /usr/local/bin/bun',
    'test ! -e /usr/local/bin/kilo; test ! -e /usr/local/bin/kilocode-control-plane',
    'test ! -e /opt/kilo-cloud/kilo-git-credential',
    'test ! -e /opt/kilo-cloud/kilo-git-sign',
    baseBinaryCheckScript(),
  ].join('\n');
}

export function verifyRuntimeBase(base: RuntimeBase, packageRoot: string): void {
  runRuntimeTool('docker', ['pull', '--platform', base.platform, base.image], packageRoot);
  const inspect = z
    .object({
      Os: z.literal(runtimeBaseOs),
      Architecture: z.literal(runtimeBaseArchitecture),
      Config: z.object({ Labels: z.record(z.string(), z.string()) }),
    })
    .parse(
      JSON.parse(
        runRuntimeTool(
          'docker',
          ['image', 'inspect', '--format', '{{json .}}', base.image],
          packageRoot
        )
      )
    );
  if (inspect.Config.Labels[inputLabel] !== base.inputId)
    throw new Error('Runtime base input identity does not match');
  runRuntimeTool(
    'docker',
    [
      'run',
      '--rm',
      '--platform',
      base.platform,
      '--entrypoint',
      '/bin/sh',
      base.image,
      '-ec',
      runtimeBaseCheckScript(),
    ],
    packageRoot,
    { includeSafeDiagnostics: true }
  );
}

export async function ensureRuntimeBase(
  store: ArtifactObjectStore,
  packageRoot: string,
  accountId: string
): Promise<RuntimeBase> {
  z.string()
    .regex(/^[a-f0-9]{32}$/)
    .parse(accountId);
  const inputId = await runtimeBaseInputId(packageRoot);
  const key = runtimeArtifactBaseKey(inputId);
  const parseStoredBase = (stored: Uint8Array) => {
    const base = runtimeBaseSchema.parse(JSON.parse(new TextDecoder().decode(stored)));
    if (
      base.inputId !== inputId ||
      !base.image.startsWith('registry.cloudflare.com/' + accountId + '/')
    )
      throw new Error('Cached runtime base does not match this publication target');
    return base;
  };
  const stored = await store.getBytes(key);
  if (stored !== null) {
    const base = parseStoredBase(stored);
    verifyRuntimeBase(base, packageRoot);
    return base;
  }
  const tag = 'kilo-runtime-base:' + inputId;
  runRuntimeTool(
    'docker',
    [
      'build',
      '--platform',
      RUNTIME_BASE_PLATFORM,
      '--file',
      'Dockerfile.containers.runtime-free',
      '--label',
      inputLabel + '=' + inputId,
      '--tag',
      tag,
      '.',
    ],
    packageRoot
  );
  runRuntimeTool('pnpm', ['exec', 'wrangler', 'containers', 'push', tag], packageRoot);
  const tagged = 'registry.cloudflare.com/' + accountId + '/' + tag;
  const digests = z
    .array(z.string())
    .parse(
      JSON.parse(
        runRuntimeTool(
          'docker',
          ['image', 'inspect', '--format', '{{json .RepoDigests}}', tagged],
          packageRoot
        )
      )
    );
  const image = digests.find(
    value =>
      digestReference.safeParse(value).success &&
      value.startsWith('registry.cloudflare.com/' + accountId + '/')
  );
  if (!image) throw new Error('Published runtime base has no immutable registry digest');
  const base = runtimeBaseSchema.parse({
    format: 1,
    inputId,
    platform: RUNTIME_BASE_PLATFORM,
    abi: RUNTIME_BASE_ABI,
    image,
  });
  verifyRuntimeBase(base, packageRoot);
  await store.putIfAbsent(key, Buffer.from(JSON.stringify(base)), 'application/json');
  const retained = await store.getBytes(key);
  if (retained === null) throw new Error('Published runtime base is missing');
  // Concurrent source SHAs can build different digests from the same base inputs.
  // Keep the first verified digest and verify it before this publisher uses it.
  const winner = parseStoredBase(retained);
  if (winner.image !== base.image) verifyRuntimeBase(winner, packageRoot);
  return winner;
}

async function linkRuntimeDockerPlugins(sourceDirectory: string, directory: string): Promise<void> {
  const plugins = path.join(sourceDirectory, 'cli-plugins');
  try {
    if (!(await fs.stat(plugins)).isDirectory()) return;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  // Keep Buildx discoverable without copying config.json, auths, proxies or credential helpers.
  await fs.symlink(plugins, path.join(directory, 'cli-plugins'), 'dir');
}

/** Keep temporary registry credentials out of the user's Docker configuration. */
function parseSafeOption(
  name: string,
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < min || resolved > max) {
    throw new RangeError(`Invalid ${name}: must be an integer in [${min}, ${max}]`);
  }
  return resolved;
}

const registryCredentialsResponseSchema = z.object({
  success: z.literal(true),
  result: z.object({
    username: z.string().min(1),
    password: z.string().min(1),
  }),
});

type RegistryCredentialsResult =
  | { ok: true; username: string; password: string }
  | { ok: false; message: string };

async function fetchRuntimeRegistryCredentials(
  accountId: string,
  apiToken: string,
  timeoutMs: number,
  signal: AbortSignal
): Promise<RegistryCredentialsResult> {
  const url =
    'https://api.cloudflare.com/client/v4/accounts/' +
    encodeURIComponent(accountId) +
    '/containers/registries/registry.cloudflare.com/credentials';
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expiration_minutes: 15, permissions: ['pull'] }),
      signal: requestSignal,
    });
  } catch {
    if (signal.aborted)
      throw signal.reason instanceof Error ? signal.reason : new Error('Interrupted');
    return { ok: false, message: 'Runtime registry credentials request failed' };
  }
  if (!response.ok) {
    return {
      ok: false,
      message: `Runtime registry credentials request failed (status=${response.status})`,
    };
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    if (signal.aborted)
      throw signal.reason instanceof Error ? signal.reason : new Error('Interrupted');
    return { ok: false, message: 'Runtime registry credentials response was invalid' };
  }
  const parsed = registryCredentialsResponseSchema.safeParse(payload);
  if (!parsed.success) {
    return { ok: false, message: 'Runtime registry credentials response was invalid' };
  }
  return {
    ok: true,
    username: parsed.data.result.username,
    password: parsed.data.result.password,
  };
}

export async function withRuntimeRegistry<T>(
  packageRoot: string,
  run: () => Promise<T>,
  options?: {
    maxLoginAttempts?: number;
    retryDelayMs?: number;
    commandTimeoutMs?: number;
    authDeadlineMs?: number;
  }
): Promise<T> {
  const maxAttempts = parseSafeOption('maxLoginAttempts', options?.maxLoginAttempts, 3, 1, 10);
  const retryDelayMs = parseSafeOption('retryDelayMs', options?.retryDelayMs, 2_000, 0, 30_000);
  const commandTimeoutMs = parseSafeOption(
    'commandTimeoutMs',
    options?.commandTimeoutMs,
    30_000,
    1,
    120_000
  );
  const authDeadlineMs = parseSafeOption(
    'authDeadlineMs',
    options?.authDeadlineMs,
    120_000,
    1,
    300_000
  );
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !apiToken) {
    throw new Error(
      'Runtime registry credentials require CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN'
    );
  }
  const deadline = Date.now() + authDeadlineMs;
  const previous = process.env.DOCKER_CONFIG;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo-runtime-registry-'));
  process.env.DOCKER_CONFIG = directory;
  try {
    await linkRuntimeDockerPlugins(
      previous ? path.resolve(packageRoot, previous) : path.join(os.homedir(), '.docker'),
      directory
    );
    let lastError: Error | undefined;
    const cancel = new AbortController();
    const onSignal = (signal: NodeJS.Signals) => {
      cancel.abort(new RuntimeToolCancelledError(signal));
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (cancel.signal.aborted) throw cancel.signal.reason;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          lastError ??= new Error('Runtime registry authentication deadline exceeded');
          break;
        }
        const credTimeoutMs = Math.min(commandTimeoutMs, remainingMs);
        let credentials: { username: string; password: string } | undefined;
        const credResult = await fetchRuntimeRegistryCredentials(
          accountId,
          apiToken,
          credTimeoutMs,
          cancel.signal
        );
        if (!credResult.ok) {
          lastError = new Error(credResult.message);
        } else {
          credentials = { username: credResult.username, password: credResult.password };
        }
        if (credentials !== undefined) {
          const loginRemainingMs = deadline - Date.now();
          if (loginRemainingMs <= 0) {
            lastError = new Error('Runtime registry authentication deadline exceeded');
            break;
          }
          const login = await runBoundedTool(
            'docker',
            [
              'login',
              'registry.cloudflare.com',
              '--username',
              credentials.username,
              '--password-stdin',
            ],
            packageRoot,
            Math.min(commandTimeoutMs, loginRemainingMs),
            cancel.signal,
            credentials.password
          );
          if (login.ok) {
            if (cancel.signal.aborted) throw cancel.signal.reason;
            lastError = undefined;
            break;
          }
          const detail = [
            login.code ? `code=${login.code}` : undefined,
            login.status !== null ? `status=${login.status}` : undefined,
            login.signal !== null ? `signal=${login.signal}` : undefined,
          ]
            .filter(Boolean)
            .join(', ');
          lastError = new Error(
            detail
              ? `Runtime registry authentication failed (${detail})`
              : 'Runtime registry authentication failed'
          );
        }
        const afterFailureMs = deadline - Date.now();
        if (attempt < maxAttempts && afterFailureMs > 0) {
          const waitMs = Math.min(retryDelayMs * attempt, afterFailureMs);
          if (waitMs > 0) {
            try {
              await sleep(waitMs, undefined, { signal: cancel.signal });
            } catch {
              if (cancel.signal.aborted) throw cancel.signal.reason;
              throw new Error('Runtime registry retry wait interrupted');
            }
          }
        }
      }
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    if (cancel.signal.aborted) throw cancel.signal.reason;
    if (lastError) throw lastError;
    return await run();
  } finally {
    if (previous === undefined) delete process.env.DOCKER_CONFIG;
    else process.env.DOCKER_CONFIG = previous;
    await fs.rm(directory, { recursive: true, force: true });
  }
}
