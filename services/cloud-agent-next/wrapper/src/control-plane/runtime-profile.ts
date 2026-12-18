import fs from 'node:fs/promises';
import path from 'node:path';
import type { ControlPlaneRouteSpec } from '../../../src/shared/control-plane-protocol.js';
import {
  buildAgentEntryFromRuntimeAgent,
  buildBuiltinAgentEntries,
  buildKiloCommandsConfiguration,
} from '../../../src/shared/runtime-profile-config.js';
import {
  isCommandGuardPermissionMap,
  narrowProfileAgents,
  permissionRulesOf,
  type PermissionMap,
} from '../../../src/shared/profile-permission-policy.js';
import { CONTROL_PLANE_SANDBOX_PERMISSION } from '../../../src/shared/control-plane-permission.js';
import { buildGitHubReviewBashRules } from '../github-review-publish-config.js';
import {
  runtimeSkillsPnpmCacheDir,
  writeRuntimeSkills,
  type RuntimeSkillInstallOptions,
} from '../runtime-skills.js';
import { writeRuntimeInstructions } from '../runtime-instructions.js';

type RuntimeProfile = Pick<
  ControlPlaneRouteSpec,
  | 'runtimeSkills'
  | 'runtimeAgents'
  | 'builtinAgents'
  | 'kiloCommands'
  | 'runtimeInstructions'
  | 'permission'
  | 'githubReviewTarget'
>;

export type RuntimeProfileMaterializer = {
  materialize(
    home: string,
    profile: RuntimeProfile,
    options?: RuntimeSkillInstallOptions
  ): Promise<void>;
  release(home: string): void;
};

export class RuntimeProfileMismatchError extends Error {
  constructor() {
    super('Workspace is already configured with a different runtime profile');
    this.name = 'RuntimeProfileMismatchError';
  }
}

type ProfileWaiter = {
  onProgress?: (detail: string) => void;
};

type MaterializedProfile = {
  configKey: string;
  controller: AbortController;
  waiters: Set<ProfileWaiter>;
  state: 'installing' | 'ready' | 'aborting' | 'idle';
  promise: Promise<void>;
};

const profileWrites = new Map<string, Promise<void>>();

export function profileConfigPath(home: string): string {
  return path.join(home, '.config', 'kilo', 'profile.json');
}

/** Disk-backed profile config keeps large prompts/templates out of the process environment. */
export function withRuntimeProfileEnvironment(
  env: Record<string, string>,
  profile: RuntimeProfile
): Record<string, string> {
  if (
    !profile.runtimeAgents?.length &&
    Object.keys(profile.builtinAgents ?? {}).length === 0 &&
    !profile.kiloCommands?.length
  ) {
    return env;
  }
  return { ...env, KILO_CONFIG: profileConfigPath(env.HOME) };
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map(key => [key, stableValue((value as Record<string, unknown>)[key])])
    );
  }
  return value;
}

/**
 * The permission map the written entries are composed against: the map the
 * route runs with, which is the platform baseline with the session command
 * policy on top. A session without a command guard states no command policy,
 * so it keeps its entries as written. A review session also carries the
 * publisher refusals the runtime writes into the same map.
 */
function composedPermissionMap(profile: RuntimeProfile): PermissionMap | undefined {
  const permission = profile.permission;
  if (permission === undefined || !isCommandGuardPermissionMap(permission)) return undefined;
  const enforced: PermissionMap = { ...CONTROL_PLANE_SANDBOX_PERMISSION, ...permission };
  if (profile.githubReviewTarget === undefined) return enforced;
  return {
    ...enforced,
    bash: { ...permissionRulesOf(enforced['bash']), ...buildGitHubReviewBashRules() },
  };
}

/**
 * Apply the permission map the session runs with to the profile once, before
 * it is keyed: the platform baseline with the session command policy on top.
 */
export function applySessionPermissionPolicy(profile: RuntimeProfile): RuntimeProfile {
  const permission = composedPermissionMap(profile);
  if (permission === undefined || profile.runtimeAgents === undefined) return profile;
  return { ...profile, runtimeAgents: narrowProfileAgents(permission, profile.runtimeAgents) };
}

export function runtimeProfileConfigKey(profile: RuntimeProfile): string {
  return JSON.stringify(
    stableValue({
      runtimeSkills: profile.runtimeSkills ?? [],
      runtimeInstructions: profile.runtimeInstructions ?? [],
      runtimeAgents: profile.runtimeAgents ?? [],
      builtinAgents: profile.builtinAgents ?? {},
      kiloCommands: profile.kiloCommands ?? [],
    })
  );
}

/**
 * Single-flight materialization per workspace HOME. Active siblings reuse a
 * successful profile and reject drift; after release a changed profile may
 * replace it.
 */
export function createRuntimeProfileMaterializer(): RuntimeProfileMaterializer {
  const profiles = new Map<string, MaterializedProfile>();

  return {
    async materialize(home, offered, options) {
      options?.signal?.throwIfAborted();
      // Apply the session command policy once, so the key describes the entries
      // that are written and a session without that policy keeps its identity.
      const profile = applySessionPermissionPolicy(offered);
      const configKey = runtimeProfileConfigKey(profile);
      let entry = profiles.get(home);
      if (entry?.state === 'aborting') entry = undefined;
      if (entry?.state === 'idle') {
        if (entry.configKey === configKey) {
          entry.state = 'ready';
          return;
        }
        profiles.delete(home);
        entry = undefined;
      }
      if (entry?.state === 'ready') {
        if (entry.configKey !== configKey) throw new RuntimeProfileMismatchError();
        return;
      }
      if (entry && entry.configKey !== configKey) throw new RuntimeProfileMismatchError();

      if (!entry) {
        const controller = new AbortController();
        const created: MaterializedProfile = {
          configKey,
          controller,
          waiters: new Set(),
          state: 'installing',
          promise: Promise.resolve(),
        };
        const sharedOptions: RuntimeSkillInstallOptions = {
          ...options,
          signal: controller.signal,
          onProgress: detail => {
            for (const waiter of created.waiters) waiter.onProgress?.(detail);
          },
        };
        created.promise = materializeRuntimeProfile(home, profile, sharedOptions).then(
          () => {
            if (profiles.get(home) !== created) return;
            if (created.state === 'installing') created.state = 'ready';
            else profiles.delete(home);
          },
          error => {
            if (profiles.get(home) === created) profiles.delete(home);
            throw error;
          }
        );
        void created.promise.catch(() => undefined);
        profiles.set(home, created);
        entry = created;
      }

      const target = entry;
      return new Promise<void>((resolve, reject) => {
        const waiter: ProfileWaiter = { onProgress: options?.onProgress };
        let settled = false;
        const settle = (error?: unknown): void => {
          if (settled) return;
          settled = true;
          options?.signal?.removeEventListener('abort', onAbort);
          target.waiters.delete(waiter);
          if (target.waiters.size === 0 && target.state === 'installing') {
            target.state = 'aborting';
            target.controller.abort();
          }
          if (error === undefined) resolve();
          else reject(error);
        };
        const onAbort = (): void =>
          settle(options?.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        target.waiters.add(waiter);
        options?.signal?.addEventListener('abort', onAbort, { once: true });
        target.promise.then(
          () => settle(),
          error => settle(error)
        );
      });
    },
    release(home) {
      const entry = profiles.get(home);
      if (entry?.state === 'ready') entry.state = 'idle';
    },
  };
}

export async function materializeRuntimeProfile(
  home: string,
  profile: RuntimeProfile,
  options?: RuntimeSkillInstallOptions
): Promise<void> {
  const installOptions: RuntimeSkillInstallOptions =
    options?.pnpmCacheDir === undefined
      ? { ...(options ?? {}), pnpmCacheDir: runtimeSkillsPnpmCacheDir(home) }
      : options;
  const previous = profileWrites.get(home) ?? Promise.resolve();
  const write = previous
    .catch(() => undefined)
    .then(async () => {
      await stageRuntimeProfile(home, profile, installOptions);
      await writeRuntimeInstructions(home, profile.runtimeInstructions, { replaceExisting: true });
    });
  profileWrites.set(home, write);
  try {
    await write;
  } finally {
    if (profileWrites.get(home) === write) profileWrites.delete(home);
  }
}

async function stageRuntimeProfile(
  home: string,
  profile: RuntimeProfile,
  options?: RuntimeSkillInstallOptions
): Promise<void> {
  options?.signal?.throwIfAborted();
  await fs.mkdir(home, { recursive: true });
  const staging = await fs.mkdtemp(path.join(home, '.profile-'));
  let preserveBackup = false;
  try {
    await writeRuntimeSkills(staging, profile.runtimeSkills, options);
    const stagedSkills = path.join(staging, '.kilocode', 'skills');
    await fs.mkdir(stagedSkills, { recursive: true });
    const hasConfig = await writeRuntimeProfileConfig(staging, profile);
    const stagedConfig = profileConfigPath(staging);
    const skills = path.join(home, '.kilocode', 'skills');
    const backup = path.join(staging, 'previous-skills');
    await fs.mkdir(path.dirname(skills), { recursive: true });
    options?.signal?.throwIfAborted();
    let hadSkills = false;
    let copiedSkills = false;
    try {
      await fs.rename(skills, backup);
      hadSkills = true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error)) throw error;
      if (error.code === 'EXDEV') {
        // A directory restored into a container image layer can refuse rename.
        await fs.cp(skills, backup, { recursive: true, verbatimSymlinks: true });
        hadSkills = true;
        copiedSkills = true;
      } else if (error.code !== 'ENOENT') {
        throw error;
      }
    }
    try {
      if (copiedSkills) await fs.rm(skills, { recursive: true, force: true });
      await fs.rename(stagedSkills, skills);
      options?.signal?.throwIfAborted();
      await commitRuntimeProfileConfig(stagedConfig, hasConfig, home);
    } catch (error) {
      try {
        await fs.rm(skills, { recursive: true, force: true });
        if (hadSkills) await fs.rename(backup, skills);
      } catch (rollbackError) {
        preserveBackup = true;
        throw new AggregateError(
          [error, rollbackError],
          hadSkills
            ? `Failed to replace runtime skills and restore previous skills; backup preserved at ${backup}`
            : 'Failed to replace runtime skills and remove the incomplete replacement'
        );
      }
      throw error;
    }
  } finally {
    if (!preserveBackup) await fs.rm(staging, { recursive: true, force: true });
  }
}

async function commitRuntimeProfileConfig(
  stagedConfig: string,
  hasConfig: boolean,
  home: string
): Promise<void> {
  const file = profileConfigPath(home);
  if (!hasConfig) {
    await fs.rm(file, { force: true });
    return;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.rename(stagedConfig, file);
}

async function writeRuntimeProfileConfig(home: string, profile: RuntimeProfile): Promise<boolean> {
  // A profile agent's permission map applies together with the session policy,
  // so write the reconciled map against the permission map this route runs with.
  // A retained workspace configuration and a stored older route both read
  // through this function, so every path writes the same effective entry.
  const { runtimeAgents } = applySessionPermissionPolicy(profile);
  const agents = {
    ...buildBuiltinAgentEntries(profile.builtinAgents),
    ...(runtimeAgents?.length
      ? Object.fromEntries(
          runtimeAgents.map(agent => [agent.slug, buildAgentEntryFromRuntimeAgent(agent)])
        )
      : {}),
  };
  const config = {
    ...(Object.keys(agents).length > 0 ? { agent: agents } : {}),
    ...(profile.kiloCommands?.length
      ? { command: buildKiloCommandsConfiguration(profile.kiloCommands) }
      : {}),
  };
  const file = profileConfigPath(home);
  if (Object.keys(config).length === 0) {
    await fs.rm(file, { force: true });
    return false;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(config), { mode: 0o600 });
  return true;
}
