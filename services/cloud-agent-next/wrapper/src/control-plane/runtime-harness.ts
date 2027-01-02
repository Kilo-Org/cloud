import type { KiloRuntimeInput } from '../../../src/shared/runtime-environment.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';
import { CLOUD_AGENT_RULES_DIRECTORY_SEGMENTS } from '../../../src/shared/cloud-agent-rules.js';
import { selectedRuntimeCli } from '../../../src/shared/runtime-distribution.js';
import {
  CLOUD_WEB_SEARCH_DISABLED_ENV,
  CLOUD_WEB_SEARCH_PROVIDER_ENV,
} from '../../../src/shared/runtime-environment.js';
import { webSearchProviderSchema } from '../../../src/shared/web-search-provider.js';
import { fetchKiloServer, type KiloServer } from '../kilo-server-auth.js';
import { logToFile } from '../utils.js';
import {
  closePinnedDescriptor,
  ensureTrustedChildDirectory,
  openTrustedChildDirectory,
  openTrustedFileAt,
  pinTrustedHome,
  renameTrustedEntryAt,
  unlinkTrustedFileAt,
  type TrustedOwner,
} from './sandbox-files.js';
import { separatesFromWrapper, type WorkloadIdentity } from './workload-identity.js';
import { createKilo2Harness } from './kilo2-harness.js';
import { createKilo2EventFeed } from './kilo2-event-feed.js';
import { createKiloHarness } from './kilo-harness.js';
import { createKiloEventFeed } from './kilo-event-feed.js';
import type { KiloFeedEvent } from './kilo-event-feed.js';
import type { KiloHarnessOptions } from './kilo-harness.js';
import { createKilo2Lifecycle } from './kilo2-lifecycle.js';
import {
  RUNTIME_HARNESSES,
  type RuntimeHarness,
} from '../../../src/shared/control-plane-runtime-contract.js';

/** Only the trusted wrapper environment selects a backend, never route/profile env. */
export function runtimeHarnessKind(
  env: Record<string, string | undefined> = process.env
): RuntimeHarness {
  return z.enum(RUNTIME_HARNESSES).parse(env.KILO_RUNTIME_HARNESS ?? 'kilo');
}

export function runtimeHarness(env: Record<string, string | undefined> = process.env) {
  const kind = runtimeHarnessKind(env);
  let lifecycle = createKilo2Lifecycle();
  return kind === 'kilo2'
    ? {
        kind,
        supportsConfigContentFile: false,
        username: 'opencode',
        dataDirectory: 'kilo2',
        cli: env.KILO_RUNTIME_CLI_PATH ? selectedRuntimeCli(env) : 'kilo2',
        ready: /^server listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/m,
        create(options: KiloHarnessOptions) {
          lifecycle = createKilo2Lifecycle();
          return createKilo2Harness({ ...options, lifecycle });
        },
        feed: createKilo2EventFeed,
        onEvent(event: KiloFeedEvent) {
          if (event.type === 'session.turn.close' && typeof event.properties.sessionID === 'string')
            lifecycle.closed(event.properties.sessionID);
        },
      }
    : {
        kind,
        supportsConfigContentFile: false,
        username: 'kilo',
        dataDirectory: 'kilo',
        cli: selectedRuntimeCli(env),
        ready: /^kilo server listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/m,
        create: createKiloHarness,
        feed: createKiloEventFeed,
        onEvent: undefined,
      };
}

/** Preserve generated Cloud permissions and profiles through v2's supported v1 config reader. */
export function kilo2RuntimeEnvironment({
  env,
  config: source,
}: KiloRuntimeInput): KiloRuntimeInput {
  const config = { ...source };
  delete config.indexing;
  if (env.KILO_CLOUD_WAKEUP_PLUGIN !== undefined) {
    const plugin = z
      .object({
        package: z.string(),
        options: z.object({ url: z.url() }),
      })
      .parse(JSON.parse(env.KILO_CLOUD_WAKEUP_PLUGIN));
    config.plugins = [...z.array(z.unknown()).parse(config.plugins ?? []), plugin];
    config.permission = {
      ...z.record(z.string(), z.unknown()).parse(config.permission ?? {}),
      'cloud-wakeup': 'allow',
    };
  }
  // Hosted sessions must not start unowned Flow sessions. Remove the built-in Flow plugin
  // after configured plugins so repository enablement cannot restore it.
  config.plugins = [
    ...z
      .array(z.unknown())
      .parse(config.plugins ?? [])
      .filter(plugin => plugin !== '-kilocode.flow'),
    '-kilocode.flow',
  ];
  if (env[CLOUD_WEB_SEARCH_DISABLED_ENV] === '1') config.websearch = false;
  else if (env[CLOUD_WEB_SEARCH_PROVIDER_ENV]) {
    config.websearch = {
      provider: webSearchProviderSchema.parse(env[CLOUD_WEB_SEARCH_PROVIDER_ENV]),
    };
  }
  // V2 does not discover legacy rules. Reuse the workspace's files as one
  // configured source, leaving repository AGENTS.md discovery and V1 unchanged.
  if (env.HOME) {
    config.instructions = [
      ...new Set([
        ...z.array(z.string()).parse(config.instructions ?? []),
        path.join(env.HOME, ...CLOUD_AGENT_RULES_DIRECTORY_SEGMENTS, '*.md'),
      ]),
    ];
    const skills = z
      .union([
        z.array(z.string()),
        z
          .object({ paths: z.array(z.string()).optional(), urls: z.array(z.string()).optional() })
          .transform(value => [...(value.paths ?? []), ...(value.urls ?? [])]),
      ])
      .parse(config.skills ?? []);
    config.skills = [...new Set([...skills, path.join(env.HOME, '.kilocode', 'skills')])];
  }
  const provider = z
    .object({
      kilo: z
        .object({ options: z.object({ baseURL: z.string().optional() }).passthrough() })
        .passthrough()
        .optional(),
    })
    .passthrough()
    .safeParse(config.provider);
  const gateway = provider.success ? provider.data.kilo?.options.baseURL : undefined;
  const nativeGateway = gateway
    ? /\/api\/(?:openrouter|gateway)\/?$/.test(gateway)
      ? gateway.replace(/\/+$/, '')
      : `${gateway.replace(/\/api\/?$/, '').replace(/\/+$/, '')}/api/openrouter`
    : undefined;
  if (nativeGateway && provider.success && provider.data.kilo) {
    config.provider = {
      ...provider.data,
      kilo: {
        ...provider.data.kilo,
        options: { ...provider.data.kilo.options, baseURL: nativeGateway },
      },
    };
  }
  const runtimeEnv: Record<string, string> = {
    ...env,
    KILO_USE_RELEASE_CONFIG: '1',
    ...(env.KILO_CONFIG ? { KILO2_CONFIG: env.KILO_CONFIG } : {}),

    ...(nativeGateway ? { KILO_AI_GATEWAY_URL: nativeGateway } : {}),
  };
  // V1 disables background subagents; V2 uses its native default.
  delete runtimeEnv.KILO_EXPERIMENTAL_BACKGROUND_SUBAGENTS;
  delete runtimeEnv.KILO_CLOUD_WAKEUP_PLUGIN;
  delete runtimeEnv[CLOUD_WEB_SEARCH_DISABLED_ENV];
  delete runtimeEnv[CLOUD_WEB_SEARCH_PROVIDER_ENV];
  return { env: runtimeEnv, config };
}

function openTrustedDirectoryUnder(
  rootPath: string,
  targetDirectory: string,
  options: { create: boolean; allowedUid?: number; owner?: TrustedOwner }
): { fd: number; path: string; rootUid: number } | null {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedTarget = path.resolve(targetDirectory);
  const insideRoot =
    resolvedTarget === resolvedRoot || resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
  const ownership = {
    ...(options.allowedUid === undefined ? {} : { allowedUid: options.allowedUid }),
    ...(options.owner === undefined ? {} : { owner: options.owner }),
  };
  const basePin = pinTrustedHome(
    insideRoot ? resolvedRoot : resolvedTarget,
    options.allowedUid === undefined ? {} : { allowedUid: options.allowedUid }
  );
  const rootUid = fsSync.fstatSync(basePin.fd).uid;
  if (!insideRoot || resolvedTarget === resolvedRoot) {
    return { fd: basePin.fd, path: basePin.path, rootUid };
  }
  const segments = path
    .relative(resolvedRoot, resolvedTarget)
    .split(path.sep)
    .filter(segment => segment.length > 0);
  let currentFd = basePin.fd;
  let currentPath = basePin.path;
  try {
    for (const segment of segments) {
      const nextFd = options.create
        ? ensureTrustedChildDirectory(currentFd, segment, {
            lexicalParent: currentPath,
            ...ownership,
          })
        : openTrustedChildDirectory(currentFd, segment, {
            lexicalParent: currentPath,
            ...(options.allowedUid === undefined ? {} : { allowedUid: options.allowedUid }),
          });
      if (nextFd === null) {
        closePinnedDescriptor(currentFd);
        return null;
      }
      closePinnedDescriptor(currentFd);
      currentFd = nextFd;
      currentPath = path.join(currentPath, segment);
    }
    return { fd: currentFd, path: currentPath, rootUid };
  } catch (error) {
    closePinnedDescriptor(currentFd);
    throw error;
  }
}

export async function prepareKilo2RuntimeEnvironment(
  input: KiloRuntimeInput,
  options: { workload?: WorkloadIdentity } = {}
): Promise<KiloRuntimeInput> {
  const { env } = input;
  const runtime = kilo2RuntimeEnvironment(input);
  const runtimeEnv = runtime.env;
  if (!env.HOME) return runtime;
  const workload =
    options.workload !== undefined && separatesFromWrapper(options.workload)
      ? options.workload
      : undefined;
  const allowedUid = workload?.uid;
  const owner =
    workload !== undefined && process.getuid?.() === 0
      ? { uid: workload.uid, gid: workload.gid }
      : undefined;
  const profilePath = runtimeEnv.KILO2_CONFIG;
  let profile: Record<string, unknown> = {};
  if (profilePath) {
    try {
      const profileDir = path.dirname(profilePath);
      const profileName = path.basename(profilePath);
      const pinned = openTrustedDirectoryUnder(env.HOME, profileDir, {
        create: false,
        allowedUid,
      });
      if (pinned === null) {
        throw Object.assign(new Error(`Missing profile directory ${profileDir}`), {
          code: 'ENOENT',
        });
      }
      let fileFd: number | null = null;
      try {
        fileFd = openTrustedFileAt(pinned.fd, profileName, {
          mode: 'read',
          lexicalParent: pinned.path,
          ...(allowedUid === undefined ? {} : { allowedUid }),
        });
        const fileStat = fsSync.fstatSync(fileFd);
        // Once HOME belongs to the workload UID, refuse any root-owned file (e.g. a hardlink).
        if (
          workload !== undefined &&
          process.getuid?.() === 0 &&
          pinned.rootUid === workload.uid &&
          fileStat.uid !== workload.uid
        ) {
          throw Object.assign(new Error(`Refusing root-owned profile ${profilePath}`), {
            code: 'EACCES',
          });
        }
        profile = z
          .record(z.string(), z.unknown())
          .parse(JSON.parse(fsSync.readFileSync(fileFd, 'utf8')));
      } finally {
        if (fileFd !== null) closePinnedDescriptor(fileFd);
        closePinnedDescriptor(pinned.fd);
      }
    } catch (error) {
      // An unreadable profile must not spend the restart budget; the Exa
      // default still applies and the spawn proceeds without profile settings.
      logToFile(
        `control-plane unreadable kilo2 profile path=${profilePath} errorClass=${
          error instanceof Error ? error.name : typeof error
        }; using web search defaults`
      );
    }
  }
  // The explicit config loads before repository config, unlike KILO_CONFIG_CONTENT.
  const directory = profilePath
    ? path.dirname(profilePath)
    : path.join(env.HOME, '.config', 'kilo');
  const configName = 'cloud-agent-v2.json';
  const configPath = path.join(directory, configName);
  const temporaryName = `${configName}.${randomUUID()}.tmp`;
  const pinnedDir = openTrustedDirectoryUnder(env.HOME, directory, {
    create: true,
    allowedUid,
    owner,
  });
  if (pinnedDir === null) {
    throw new Error(`Unable to open kilo2 config directory ${directory}`);
  }
  try {
    const tempFd = openTrustedFileAt(pinnedDir.fd, temporaryName, {
      mode: 'write',
      createMode: 0o600,
      lexicalParent: pinnedDir.path,
      ...(allowedUid === undefined ? {} : { allowedUid }),
      ...(owner === undefined ? {} : { owner }),
    });
    try {
      fsSync.writeFileSync(tempFd, JSON.stringify({ websearch: { provider: 'exa' }, ...profile }));
    } finally {
      closePinnedDescriptor(tempFd);
    }
    renameTrustedEntryAt(pinnedDir.fd, temporaryName, pinnedDir.fd, configName);
  } catch (error) {
    try {
      unlinkTrustedFileAt(pinnedDir.fd, temporaryName, { lexicalParent: pinnedDir.path });
    } catch {
      // Preserve the original write failure when temporary cleanup fails.
    }
    throw error;
  } finally {
    closePinnedDescriptor(pinnedDir.fd);
  }
  runtimeEnv.KILO2_CONFIG = configPath;
  return runtime;
}

export async function probeKilo2Health(server: KiloServer, signal: AbortSignal): Promise<boolean> {
  const response = await fetchKiloServer(server, '/api/info', { signal });
  if (!response.ok) return false;
  return z
    .object({ version: z.string(), pid: z.number().int().nonnegative() })
    .safeParse(await response.json()).success;
}
