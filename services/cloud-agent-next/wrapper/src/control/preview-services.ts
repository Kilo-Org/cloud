import { readFile, readdir, readlink } from 'fs/promises';
import { basename, join } from 'path';
import { PREVIEW_PORT_MAX, PREVIEW_PORT_MIN } from '../../../src/shared/preview-port.js';
import {
  PREVIEW_SERVICES_MAX_COUNT,
  type PreviewService,
} from '../../../src/shared/preview-services.js';
import { isKiloServerProcess, readProcessEntries, type ProcessEntry } from '../tool-cgroup.js';

/**
 * Live preview discovery inside one sandbox. It reads listening TCP sockets
 * from `/proc/net/tcp` and `/proc/net/tcp6`, attributes each socket inode to a
 * process through `/proc/<pid>/fd`, and derives a safe label from an allowlist
 * of executable/framework names. It never returns argv, environment values or
 * filesystem paths.
 */

const TCP_LISTEN_STATE = '0A';
const SOCKET_LINK = /^socket:\[(\d+)\]$/;
const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const SAFE_DIRECTORY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const PREVIEW_SCAN_TIMEOUT_MS = 2_000;
const PREVIEW_SCAN_MAX_PROCESSES = 8_192;
const PREVIEW_SCAN_PROCESS_CONCURRENCY = 16;
const PREVIEW_SCAN_FD_CONCURRENCY = 32;

/** Allowlisted framework/server labels. Matching is on an argv basename. */
const FRAMEWORK_LABELS: Record<string, string> = {
  next: 'Next.js',
  'next-server': 'Next.js',
  nextjs: 'Next.js',
  vite: 'Vite',
  webpack: 'Webpack',
  'webpack-dev-server': 'Webpack',
  'react-scripts': 'React',
  astro: 'Astro',
  nuxt: 'Nuxt',
  nuxt3: 'Nuxt',
  svelte: 'Svelte',
  sveltekit: 'SvelteKit',
  remix: 'Remix',
  angular: 'Angular',
  ng: 'Angular',
  gatsby: 'Gatsby',
  parcel: 'Parcel',
  expo: 'Expo',
  metro: 'Metro',
  storybook: 'Storybook',
  uvicorn: 'Uvicorn',
  gunicorn: 'Gunicorn',
  hypercorn: 'Hypercorn',
  flask: 'Flask',
  django: 'Django',
  'manage.py': 'Django',
  fastapi: 'FastAPI',
  rails: 'Rails',
  puma: 'Puma',
  artisan: 'PHP',
  'http-server': 'Static server',
  serve: 'Static server',
  sirv: 'Static server',
  'live-server': 'Static server',
};

const EXECUTABLE_LABELS: Record<string, string> = {
  node: 'Node.js',
  nodejs: 'Node.js',
  bun: 'Bun',
  deno: 'Deno',
  python: 'Python',
  python3: 'Python',
  php: 'PHP',
  ruby: 'Ruby',
  java: 'Java',
  go: 'Go',
  air: 'Go',
  cargo: 'Rust',
  dotnet: '.NET',
  spring: 'Spring',
  tsx: 'tsx',
};

const SHELL_BASENAMES = new Set(['bash', 'sh', 'zsh', 'fish', 'dash', 'ash']);

const FALLBACK_SERVICE_NAME = 'HTTP server';

type ListenerSocket = { inode: number; port: number };

export type PreviewServiceScanOptions = {
  procRoot?: string;
  signal?: AbortSignal;
  maxServices?: number;
  maxProcesses?: number;
  /** Ports the caller must never offer (Kilo control, provider control). */
  excludedPorts?: readonly number[];
  deadlineMs?: number;
  now?: () => number;
  /** Injectable filesystem reads for deterministic concurrency tests. */
  readFile?: (path: string) => Promise<string>;
  readdir?: (path: string) => Promise<string[]>;
  readlink?: (path: string) => Promise<string>;
};

export class PreviewServiceScanTimeoutError extends Error {
  constructor() {
    super('Preview service scan exceeded its time budget');
    this.name = 'PreviewServiceScanTimeoutError';
  }
}

function safeToken(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const leaf = value.slice(value.lastIndexOf('/') + 1);
  if (!SAFE_LABEL.test(leaf)) return undefined;
  return leaf;
}

type ScanGuard = {
  signal: AbortSignal | undefined;
  now: () => number;
  deadline: number;
  isCancelled: () => boolean;
};

function isPastDeadline(guard: ScanGuard): boolean {
  return guard.isCancelled() || guard.signal?.aborted === true || guard.now() >= guard.deadline;
}

function assertNotAborted(guard: ScanGuard): void {
  if (isPastDeadline(guard)) throw new PreviewServiceScanTimeoutError();
}

function withDeadline<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  now: () => number,
  deadline: number,
  onTimeout?: () => void
): Promise<T> {
  if (signal?.aborted === true || now() >= deadline) {
    promise.catch(() => undefined);
    onTimeout?.();
    return Promise.reject(new PreviewServiceScanTimeoutError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      action();
    };
    const onAbort = (): void => {
      finish(() => {
        onTimeout?.();
        reject(new PreviewServiceScanTimeoutError());
      });
    };
    const timer = setTimeout(onAbort, Math.max(0, deadline - now()));
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => finish(() => resolve(value)),
      error => finish(() => reject(error))
    );
  });
}

function parseTcpFile(text: string): ListenerSocket[] {
  const listeners: ListenerSocket[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    // sl local_address rem_address st ... uid timeout inode
    if (fields.length < 10 || fields[3] !== TCP_LISTEN_STATE) continue;
    const local = fields[1];
    const separator = local.lastIndexOf(':');
    if (separator === -1) continue;
    const port = Number.parseInt(local.slice(separator + 1), 16);
    const inode = Number.parseInt(fields[9], 10);
    if (!Number.isInteger(port) || !Number.isInteger(inode) || inode <= 0) continue;
    if (port < PREVIEW_PORT_MIN || port > PREVIEW_PORT_MAX) continue;
    listeners.push({ inode, port });
  }
  return listeners;
}

async function readListenerSockets(
  procRoot: string,
  guard: ScanGuard,
  readFileHook: (path: string) => Promise<string>
): Promise<ListenerSocket[]> {
  const listeners: ListenerSocket[] = [];
  let readAnyTable = false;
  for (const name of ['tcp', 'tcp6']) {
    assertNotAborted(guard);
    let text: string;
    try {
      text = await readFileHook(join(procRoot, 'net', name));
      readAnyTable = true;
    } catch {
      if (isPastDeadline(guard)) throw new PreviewServiceScanTimeoutError();
      continue;
    }
    listeners.push(...parseTcpFile(text));
  }
  if (!readAnyTable) throw new Error('The sandbox TCP listener tables are not readable');
  return listeners;
}

async function readCandidatePids(
  procRoot: string,
  maxProcesses: number,
  guard: ScanGuard,
  readdirHook: (path: string) => Promise<string[]>
): Promise<number[]> {
  assertNotAborted(guard);
  let names: string[];
  try {
    names = await readdirHook(procRoot);
  } catch {
    if (isPastDeadline(guard)) throw new PreviewServiceScanTimeoutError();
    return [];
  }
  assertNotAborted(guard);
  return names
    .filter(name => /^\d+$/.test(name))
    .map(name => Number.parseInt(name, 10))
    .sort((left, right) => left - right)
    .slice(0, maxProcesses);
}

async function readOwnerPids(
  procRoot: string,
  inodes: ReadonlySet<number>,
  excludedPids: ReadonlySet<number>,
  candidates: readonly number[],
  guard: ScanGuard,
  readdirHook: (path: string) => Promise<string[]>,
  readlinkHook: (path: string) => Promise<string>,
  scannedPids: Map<number, readonly number[]>
): Promise<Map<number, number>> {
  const owners = new Map<number, number>();
  if (inodes.size === 0) return owners;

  let failure: unknown;
  let maxOwnerPid = -1;
  const canImprove = (pid: number): boolean => owners.size < inodes.size || pid < maxOwnerPid;
  const recordOwner = (inode: number, pid: number): void => {
    const existing = owners.get(inode);
    if (existing !== undefined && existing <= pid) return;
    owners.set(inode, pid);
    maxOwnerPid = -1;
    for (const owner of owners.values()) {
      if (owner > maxOwnerPid) maxOwnerPid = owner;
    }
  };

  let activeLinks = 0;
  const linkWaiters: Array<() => void> = [];
  const acquireLink = async (): Promise<void> => {
    while (activeLinks >= PREVIEW_SCAN_FD_CONCURRENCY) {
      await new Promise<void>(resolve => linkWaiters.push(resolve));
    }
    activeLinks += 1;
  };
  const releaseLink = (): void => {
    activeLinks -= 1;
    linkWaiters.shift()?.();
  };

  let next = 0;
  const worker = async (): Promise<void> => {
    while (failure === undefined) {
      if (owners.size >= inodes.size) return;
      const index = next;
      next += 1;
      if (index >= candidates.length) return;
      const pid = candidates[index];
      if (excludedPids.has(pid)) continue;
      if (!canImprove(pid)) return;
      const cachedMatches = scannedPids.get(pid);
      if (cachedMatches !== undefined) {
        for (const inode of cachedMatches) {
          if (inodes.has(inode)) recordOwner(inode, pid);
        }
        continue;
      }
      try {
        assertNotAborted(guard);
        let names: string[];
        try {
          names = await readdirHook(join(procRoot, String(pid), 'fd'));
        } catch {
          if (isPastDeadline(guard)) {
            throw new PreviewServiceScanTimeoutError();
          }
          continue;
        }
        const matches = new Set<number>();
        let complete = true;
        for (let start = 0; start < names.length; start += PREVIEW_SCAN_FD_CONCURRENCY) {
          if (failure !== undefined) {
            complete = false;
            return;
          }
          if (!canImprove(pid)) {
            complete = false;
            return;
          }
          assertNotAborted(guard);
          const batch = names.slice(start, start + PREVIEW_SCAN_FD_CONCURRENCY);
          await Promise.all(
            batch.map(async name => {
              if (failure !== undefined || !canImprove(pid)) {
                complete = false;
                return;
              }
              assertNotAborted(guard);
              await acquireLink();
              try {
                if (failure !== undefined || !canImprove(pid)) {
                  complete = false;
                  return;
                }
                assertNotAborted(guard);
                let target: string;
                try {
                  target = await readlinkHook(join(procRoot, String(pid), 'fd', name));
                } catch {
                  if (isPastDeadline(guard)) {
                    throw new PreviewServiceScanTimeoutError();
                  }
                  complete = false;
                  return;
                }
                if (failure !== undefined) {
                  complete = false;
                  return;
                }
                const match = SOCKET_LINK.exec(target);
                if (match === null) return;
                const inode = Number.parseInt(match[1], 10);
                if (!inodes.has(inode)) return;
                matches.add(inode);
                recordOwner(inode, pid);
              } finally {
                releaseLink();
              }
            })
          );
        }
        if (complete && failure === undefined) {
          scannedPids.set(pid, [...matches]);
        }
      } catch (error) {
        if (failure === undefined) failure = error;
        return;
      }
    }
  };

  const concurrency = Math.min(PREVIEW_SCAN_PROCESS_CONCURRENCY, candidates.length);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (failure !== undefined) throw failure;
  return owners;
}

async function readDirectoryLabel(
  procRoot: string,
  pid: number,
  guard: ScanGuard,
  readlinkHook: (path: string) => Promise<string>
): Promise<string | undefined> {
  assertNotAborted(guard);
  try {
    const target = await readlinkHook(join(procRoot, String(pid), 'cwd'));
    const leaf = basename(target);
    return SAFE_DIRECTORY.test(leaf) && leaf !== '/' ? leaf : undefined;
  } catch {
    if (isPastDeadline(guard)) throw new PreviewServiceScanTimeoutError();
    return undefined;
  }
}

function frameworkLabel(argv: readonly string[]): string | undefined {
  const executable = safeToken(argv[0]);
  if (executable !== undefined && SHELL_BASENAMES.has(executable.toLowerCase())) {
    return undefined;
  }
  for (const argument of argv) {
    const token = safeToken(argument)?.toLowerCase();
    if (token === undefined || !Object.hasOwn(FRAMEWORK_LABELS, token)) continue;
    const label = FRAMEWORK_LABELS[token];
    if (label !== undefined) return label;
  }
  return undefined;
}

function executableLabel(entry: ProcessEntry): string | undefined {
  const executable = safeToken(entry.argv[0]);
  if (executable === undefined) return undefined;
  const token = executable.toLowerCase();
  return Object.hasOwn(EXECUTABLE_LABELS, token) ? EXECUTABLE_LABELS[token] : undefined;
}

function deriveServiceName(entry: ProcessEntry | undefined): string {
  if (entry === undefined) return FALLBACK_SERVICE_NAME;
  const framework = frameworkLabel(entry.argv);
  if (framework !== undefined) return framework;
  return executableLabel(entry) ?? FALLBACK_SERVICE_NAME;
}

/**
 * Discovers live listening services. Callers get a deterministic, deduplicated
 * and sorted list. A successful scan with no listeners returns an empty list;
 * a timeout throws so the caller can distinguish "nothing listening" from "could
 * not look".
 */
export async function scanPreviewServices(
  options: PreviewServiceScanOptions = {}
): Promise<PreviewService[]> {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.deadlineMs ?? PREVIEW_SCAN_TIMEOUT_MS);
  const procRoot = options.procRoot ?? '/proc';
  const maxServices = options.maxServices ?? PREVIEW_SERVICES_MAX_COUNT;
  const maxProcesses = options.maxProcesses ?? PREVIEW_SCAN_MAX_PROCESSES;
  const excludedPorts = new Set(options.excludedPorts ?? []);
  const readFileHook = options.readFile ?? (path => readFile(path, 'utf8'));
  const readdirHook = options.readdir ?? (path => readdir(path));
  const readlinkHook = options.readlink ?? (path => readlink(path));

  const cancelled = { value: false };
  const guard: ScanGuard = {
    signal: options.signal,
    now,
    deadline,
    isCancelled: () => cancelled.value,
  };
  if (isPastDeadline(guard)) {
    cancelled.value = true;
    throw new PreviewServiceScanTimeoutError();
  }

  const scan = async (): Promise<PreviewService[]> => {
    const listeners = (await readListenerSockets(procRoot, guard, readFileHook)).filter(
      listener => !excludedPorts.has(listener.port)
    );
    if (listeners.length === 0) return [];
    assertNotAborted(guard);

    const inodes = new Set(listeners.map(listener => listener.inode));
    const candidates = await readCandidatePids(procRoot, maxProcesses, guard, readdirHook);
    const owners = new Map<number, ProcessEntry>();
    const unresolved = new Set(inodes);
    const excludedPids = new Set<number>();
    const scannedPids = new Map<number, readonly number[]>();
    const processEntries = new Map<number, ProcessEntry>();
    while (unresolved.size > 0) {
      const ownerPids = await readOwnerPids(
        procRoot,
        unresolved,
        excludedPids,
        candidates,
        guard,
        readdirHook,
        readlinkHook,
        scannedPids
      );
      if (ownerPids.size === 0) break;
      const missingPids = new Set<number>();
      for (const pid of ownerPids.values()) {
        if (!processEntries.has(pid)) missingPids.add(pid);
      }
      if (missingPids.size > 0) {
        assertNotAborted(guard);
        const entries = await readProcessEntries(procRoot, missingPids, {
          concurrency: PREVIEW_SCAN_PROCESS_CONCURRENCY,
          readFile: readFileHook,
          readLink: readlinkHook,
          readDirectory: readdirHook,
          check: () => assertNotAborted(guard),
        });
        assertNotAborted(guard);
        for (const pid of missingPids) {
          const entry = entries.get(pid);
          if (entry === undefined) {
            excludedPids.add(pid);
          } else {
            processEntries.set(pid, entry);
          }
        }
      }
      for (const [inode, pid] of ownerPids) {
        const entry = processEntries.get(pid);
        if (entry === undefined) continue;
        owners.set(inode, entry);
        unresolved.delete(inode);
      }
    }
    const discoverable = listeners.filter(listener => {
      const owner = owners.get(listener.inode);
      return owner !== undefined && !isKiloServerProcess(owner.argv, owner.exe);
    });

    const inodesByPort = new Map<number, number[]>();
    for (const listener of discoverable) {
      const portInodes = inodesByPort.get(listener.port);
      if (portInodes === undefined) {
        inodesByPort.set(listener.port, [listener.inode]);
      } else if (!portInodes.includes(listener.inode)) {
        portInodes.push(listener.inode);
      }
    }

    const services: PreviewService[] = [];
    for (const port of [...inodesByPort.keys()].sort((left, right) => left - right)) {
      if (services.length >= maxServices) break;
      assertNotAborted(guard);
      const portInodes = inodesByPort.get(port) ?? [];
      const entry = portInodes
        .map(inode => owners.get(inode))
        .filter((candidate): candidate is ProcessEntry => candidate !== undefined)
        .sort((left, right) => left.pid - right.pid)[0];
      const name = deriveServiceName(entry);
      const directory =
        entry === undefined
          ? undefined
          : await readDirectoryLabel(procRoot, entry.pid, guard, readlinkHook);
      services.push({
        port,
        name,
        ...(directory === undefined ? {} : { description: `in ${directory}` }),
      });
    }

    return services;
  };

  return withDeadline(scan(), options.signal, now, deadline, () => {
    cancelled.value = true;
  });
}
