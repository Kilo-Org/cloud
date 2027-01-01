import { fstatSync, type Stats } from 'node:fs';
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
import {
  chownTrustedEntryAt,
  chownTrustedTreeAt,
  closePinnedDescriptor,
  copyTrustedDirectoryAt,
  ensureTrustedChildDirectory,
  openTrustedChildDirectory,
  openTrustedFileAt,
  pinTrustedHome,
  removeTrustedEntryAt,
  renameTrustedEntryAt,
  unlinkTrustedFileAt,
  verifyTrustedHome,
  writeTrustedFileAt,
  type TrustedDirectoryPin,
  type TrustedOwner,
} from './sandbox-files.js';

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
      await writeRuntimeInstructions(home, profile.runtimeInstructions, {
        replaceExisting: true,
        ...(installOptions.trustedUid === undefined
          ? {}
          : { trustedUid: installOptions.trustedUid }),
        ...(installOptions.trustedOwner === undefined
          ? {}
          : { trustedOwner: installOptions.trustedOwner }),
      });
    });
  profileWrites.set(home, write);
  try {
    await write;
  } finally {
    if (profileWrites.get(home) === write) profileWrites.delete(home);
  }
}

type DirectoryIdentity = { dev: number; ino: number };

type StagingPin = {
  path: string;
  fd: number;
  identity: DirectoryIdentity;
};

function profilePathError(message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code: 'EACCES' });
}

type TrustedChildOpener = (
  parentFd: number,
  segment: string,
  lexicalParent: string
) => number | null;

function walkTrustedSubdirectories(
  parentFd: number,
  parentPath: string,
  segments: readonly string[],
  openChild: TrustedChildOpener
): number | null {
  let currentFd = parentFd;
  let owns = false;
  let currentPath = parentPath;
  try {
    for (const segment of segments) {
      const next = openChild(currentFd, segment, currentPath);
      if (next === null) return null;
      if (owns) closePinnedDescriptor(currentFd);
      currentFd = next;
      owns = true;
      currentPath = path.join(currentPath, segment);
    }
    if (!owns) return null;
    owns = false;
    return currentFd;
  } finally {
    if (owns) closePinnedDescriptor(currentFd);
  }
}

function ensureTrustedSubdirectories(
  parentFd: number,
  parentPath: string,
  segments: readonly string[],
  allowedUid?: number,
  owner?: TrustedOwner
): number | null {
  return walkTrustedSubdirectories(
    parentFd,
    parentPath,
    segments,
    (currentFd, segment, lexicalParent) =>
      ensureTrustedChildDirectory(currentFd, segment, {
        lexicalParent,
        ...(allowedUid === undefined ? {} : { allowedUid }),
        ...(owner === undefined ? {} : { owner }),
      })
  );
}

function openTrustedSubdirectory(
  parentFd: number,
  parentPath: string,
  segments: readonly string[],
  allowedUid?: number
): number | null {
  return walkTrustedSubdirectories(
    parentFd,
    parentPath,
    segments,
    (currentFd, segment, lexicalParent) =>
      openTrustedChildDirectory(currentFd, segment, {
        lexicalParent,
        ...(allowedUid === undefined ? {} : { allowedUid }),
      })
  );
}

function verifyHomeIdentity(homePin: TrustedDirectoryPin, allowedUid?: number): void {
  const info = fstatSync(homePin.fd);
  if (!info.isDirectory() || info.dev !== homePin.dev || info.ino !== homePin.ino) {
    throw profilePathError(`Refusing replaced home ${homePin.path}`);
  }
  verifyTrustedHome(homePin.path, homePin, allowedUid === undefined ? {} : { allowedUid });
}

function assertPrivateStaging(info: Stats, label: string): void {
  const euid = typeof process.geteuid === 'function' ? process.geteuid() : 0;
  if (!info.isDirectory() || info.uid !== euid || (info.mode & 0o777) !== 0o700) {
    throw profilePathError(`Refusing untrusted staging directory ${label}`);
  }
}

function verifyStaging(
  homePin: TrustedDirectoryPin,
  staging: StagingPin,
  allowedUid?: number
): void {
  verifyHomeIdentity(homePin, allowedUid);
  const pinnedInfo = fstatSync(staging.fd);
  assertPrivateStaging(pinnedInfo, staging.path);
  if (pinnedInfo.dev !== staging.identity.dev || pinnedInfo.ino !== staging.identity.ino) {
    throw profilePathError(`Refusing replaced staging directory ${staging.path}`);
  }
  const childFd = openTrustedChildDirectory(homePin.fd, path.basename(staging.path), {
    lexicalParent: homePin.path,
  });
  if (childFd === null) {
    throw profilePathError(`Missing staging directory ${staging.path}`);
  }
  try {
    const childInfo = fstatSync(childFd);
    if (
      childInfo.dev !== staging.identity.dev ||
      childInfo.ino !== staging.identity.ino ||
      !childInfo.isDirectory() ||
      childInfo.uid !== pinnedInfo.uid ||
      (childInfo.mode & 0o777) !== 0o700
    ) {
      throw profilePathError(`Refusing replaced staging directory ${staging.path}`);
    }
  } finally {
    closePinnedDescriptor(childFd);
  }
}

type TrustedCachePin = { path: string; fd: number };

function ensureTrustedPnpmCache(
  homePin: TrustedDirectoryPin,
  options: RuntimeSkillInstallOptions | undefined
): TrustedCachePin {
  const raw = options?.pnpmCacheDir ?? runtimeSkillsPnpmCacheDir(homePin.path);
  if (raw.length === 0 || raw.includes('\0')) {
    throw profilePathError('Invalid pnpm cache path');
  }
  // Resolve only after rejecting traversal, so a symlink followed by ".." cannot
  // validate one lexical path while the OS resolves another.
  if (raw.split(/[\\/]/).some(segment => segment === '..')) {
    throw profilePathError('Refusing traversal in pnpm cache path');
  }
  const cacheDir = path.resolve(raw);
  const relative = path.relative(homePin.path, cacheDir);
  // The cache is pruned recursively, so it must be a dedicated directory beneath
  // HOME rather than HOME itself, an ancestor, or a shared external directory.
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw profilePathError('Refusing untrusted pnpm cache path');
  }
  const segments = relative.split(path.sep).filter(segment => segment.length > 0);
  if (segments.length === 0) {
    throw profilePathError('Refusing untrusted pnpm cache path');
  }
  const fd = ensureTrustedSubdirectories(homePin.fd, homePin.path, segments, options?.trustedUid);
  if (fd === null) throw profilePathError('Missing pnpm cache directory');
  return { path: cacheDir, fd };
}

function assertTrustedHomeSkillsIfPresent(homePin: TrustedDirectoryPin, allowedUid?: number): void {
  const kilocodeFd = openTrustedSubdirectory(homePin.fd, homePin.path, ['.kilocode'], allowedUid);
  if (kilocodeFd === null) return;
  try {
    const skillsFd = openTrustedChildDirectory(kilocodeFd, 'skills', {
      lexicalParent: path.join(homePin.path, '.kilocode'),
      ...(allowedUid === undefined ? {} : { allowedUid }),
    });
    if (skillsFd !== null) closePinnedDescriptor(skillsFd);
  } finally {
    closePinnedDescriptor(kilocodeFd);
  }
}

async function removeHomeSkills(homePin: TrustedDirectoryPin, allowedUid?: number): Promise<void> {
  const kilocodeFd = openTrustedSubdirectory(homePin.fd, homePin.path, ['.kilocode'], allowedUid);
  if (kilocodeFd === null) return;
  try {
    await removeTrustedEntryAt(kilocodeFd, 'skills');
  } finally {
    closePinnedDescriptor(kilocodeFd);
  }
}

function restorePreviousSkills(
  homePin: TrustedDirectoryPin,
  staging: StagingPin,
  allowedUid?: number
): void {
  const backupFd = openTrustedChildDirectory(staging.fd, 'previous-skills', {
    lexicalParent: staging.path,
    ...(allowedUid === undefined ? {} : { allowedUid }),
  });
  if (backupFd === null) throw profilePathError('Missing previous skills backup');
  closePinnedDescriptor(backupFd);
  const homeKilocodeFd = openTrustedSubdirectory(
    homePin.fd,
    homePin.path,
    ['.kilocode'],
    allowedUid
  );
  if (homeKilocodeFd === null) throw profilePathError('Missing home skills directory');
  try {
    renameTrustedEntryAt(staging.fd, 'previous-skills', homeKilocodeFd, 'skills');
  } finally {
    closePinnedDescriptor(homeKilocodeFd);
  }
}

function swapStagedSkills(
  homePin: TrustedDirectoryPin,
  staging: StagingPin,
  allowedUid?: number,
  owner?: TrustedOwner
): void {
  const stagedKilocodeFd = openTrustedSubdirectory(staging.fd, staging.path, ['.kilocode']);
  if (stagedKilocodeFd === null) throw profilePathError('Missing staged skills directory');
  let homeKilocodeFd: number | null = null;
  try {
    homeKilocodeFd = openTrustedSubdirectory(homePin.fd, homePin.path, ['.kilocode'], allowedUid);
    if (homeKilocodeFd === null) throw profilePathError('Missing home skills directory');
    const stagedSkillsFd = openTrustedChildDirectory(stagedKilocodeFd, 'skills', {
      lexicalParent: path.join(staging.path, '.kilocode'),
    });
    if (stagedSkillsFd === null) throw profilePathError('Missing staged skills directory');
    closePinnedDescriptor(stagedSkillsFd);
    // Assign ownership inside the private staging directory before atomic rename into HOME.
    if (owner !== undefined) {
      chownTrustedTreeAt(stagedKilocodeFd, 'skills', owner, {
        lexicalParent: path.join(staging.path, '.kilocode'),
        allowedUid,
      });
    }
    renameTrustedEntryAt(stagedKilocodeFd, 'skills', homeKilocodeFd, 'skills');
  } finally {
    if (homeKilocodeFd !== null) closePinnedDescriptor(homeKilocodeFd);
    closePinnedDescriptor(stagedKilocodeFd);
  }
}

async function removeStagingDirectory(
  homePin: TrustedDirectoryPin,
  staging: StagingPin
): Promise<void> {
  await removeTrustedEntryAt(homePin.fd, path.basename(staging.path));
}

async function stageRuntimeProfile(
  home: string,
  profile: RuntimeProfile,
  options?: RuntimeSkillInstallOptions
): Promise<void> {
  options?.signal?.throwIfAborted();
  const owner = options?.trustedOwner;
  const allowedUid = owner?.uid ?? options?.trustedUid;
  const homePin = pinTrustedHome(home, allowedUid === undefined ? {} : { allowedUid });
  let stagingPath = '';
  let stagingFd: number | null = null;
  let staging: StagingPin | null = null;
  let cacheFd: number | null = null;
  let preserveBackup = false;
  let failure: unknown;
  let hasFailure = false;
  try {
    const hasRemoteSkills =
      profile.runtimeSkills?.some(skill => skill.source !== undefined) ?? false;
    let skillOptions = options;
    if (hasRemoteSkills) {
      const cache = ensureTrustedPnpmCache(homePin, options);
      cacheFd = cache.fd;
      skillOptions = { ...(options ?? {}), pnpmCacheDir: cache.path, pnpmCacheFd: cache.fd };
    }
    verifyHomeIdentity(homePin, allowedUid);
    stagingPath = await fs.mkdtemp(path.join(homePin.path, '.profile-'));
    const openedStagingFd = openTrustedChildDirectory(homePin.fd, path.basename(stagingPath), {
      lexicalParent: homePin.path,
    });
    if (openedStagingFd === null) {
      throw profilePathError(`Missing staging directory ${stagingPath}`);
    }
    stagingFd = openedStagingFd;
    const stagingInfo = fstatSync(stagingFd);
    assertPrivateStaging(stagingInfo, stagingPath);
    staging = {
      path: stagingPath,
      fd: stagingFd,
      identity: { dev: stagingInfo.dev, ino: stagingInfo.ino },
    };
    verifyStaging(homePin, staging, allowedUid);

    await writeRuntimeSkills(staging.path, profile.runtimeSkills, {
      ...skillOptions,
      homeFd: staging.fd,
    });
    verifyStaging(homePin, staging, allowedUid);

    const stagedSkillsFd = ensureTrustedSubdirectories(staging.fd, staging.path, [
      '.kilocode',
      'skills',
    ]);
    if (stagedSkillsFd !== null) closePinnedDescriptor(stagedSkillsFd);
    const hasConfig = await writeRuntimeProfileConfig(staging, profile);
    verifyStaging(homePin, staging, allowedUid);
    const backup = path.join(staging.path, 'previous-skills');
    const kilocodeFd = ensureTrustedSubdirectories(
      homePin.fd,
      homePin.path,
      ['.kilocode'],
      allowedUid,
      owner
    );
    if (kilocodeFd !== null) closePinnedDescriptor(kilocodeFd);
    assertTrustedHomeSkillsIfPresent(homePin, allowedUid);
    verifyStaging(homePin, staging, allowedUid);
    options?.signal?.throwIfAborted();
    let hadSkills = false;
    let copiedSkills = false;
    const backupHomeKilocodeFd = openTrustedSubdirectory(
      homePin.fd,
      homePin.path,
      ['.kilocode'],
      allowedUid
    );
    if (backupHomeKilocodeFd === null) throw profilePathError('Missing home skills directory');
    try {
      renameTrustedEntryAt(backupHomeKilocodeFd, 'skills', staging.fd, 'previous-skills');
      hadSkills = true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error)) throw error;
      if (error.code === 'EXDEV') {
        // A directory restored into a container image layer can refuse rename.
        verifyStaging(homePin, staging, allowedUid);
        assertTrustedHomeSkillsIfPresent(homePin, allowedUid);
        const sourceFd = openTrustedChildDirectory(backupHomeKilocodeFd, 'skills', {
          lexicalParent: path.join(homePin.path, '.kilocode'),
          ...(allowedUid === undefined ? {} : { allowedUid }),
        });
        if (sourceFd === null) throw error;
        try {
          copyTrustedDirectoryAt(sourceFd, staging.fd, 'previous-skills');
        } finally {
          closePinnedDescriptor(sourceFd);
        }
        hadSkills = true;
        copiedSkills = true;
      } else if (error.code !== 'ENOENT') {
        throw error;
      }
    } finally {
      closePinnedDescriptor(backupHomeKilocodeFd);
    }
    try {
      if (copiedSkills) {
        verifyStaging(homePin, staging, allowedUid);
        assertTrustedHomeSkillsIfPresent(homePin, allowedUid);
        await removeHomeSkills(homePin, allowedUid);
      }
      verifyStaging(homePin, staging, allowedUid);
      assertTrustedHomeSkillsIfPresent(homePin, allowedUid);
      swapStagedSkills(homePin, staging, allowedUid, owner);
      options?.signal?.throwIfAborted();
      await commitRuntimeProfileConfig(hasConfig, homePin, staging, allowedUid, owner);
    } catch (error) {
      try {
        verifyStaging(homePin, staging, allowedUid);
        assertTrustedHomeSkillsIfPresent(homePin, allowedUid);
        await removeHomeSkills(homePin, allowedUid);
        if (hadSkills) {
          verifyStaging(homePin, staging, allowedUid);
          assertTrustedHomeSkillsIfPresent(homePin, allowedUid);
          restorePreviousSkills(homePin, staging, allowedUid);
        }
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
  } catch (error) {
    failure = error;
    hasFailure = true;
  } finally {
    try {
      if (staging !== null && !preserveBackup) {
        try {
          verifyStaging(homePin, staging, allowedUid);
          await removeStagingDirectory(homePin, staging);
        } catch (cleanupError) {
          // A replaced HOME or staging directory must not mask the failure that
          // is already propagating from the body.
          if (!hasFailure) {
            failure = cleanupError;
            hasFailure = true;
          }
        }
      }
    } finally {
      if (cacheFd !== null) closePinnedDescriptor(cacheFd);
      if (stagingFd !== null) closePinnedDescriptor(stagingFd);
      closePinnedDescriptor(homePin.fd);
    }
  }
  if (hasFailure) throw failure;
}

function removeTrustedConfigIfPresent(
  configFd: number,
  lexicalParent: string,
  beforeRemove?: () => void,
  allowedUid?: number
): void {
  try {
    const existingFd = openTrustedFileAt(configFd, 'profile.json', {
      mode: 'read',
      lexicalParent,
      ...(allowedUid === undefined ? {} : { allowedUid }),
    });
    closePinnedDescriptor(existingFd);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  beforeRemove?.();
  unlinkTrustedFileAt(configFd, 'profile.json', { lexicalParent });
}

function assertTrustedConfigFile(
  configFd: number,
  lexicalParent: string,
  message: string,
  allowedUid?: number
): void {
  const fileFd = openTrustedFileAt(configFd, 'profile.json', {
    mode: 'read',
    lexicalParent,
    ...(allowedUid === undefined ? {} : { allowedUid }),
  });
  try {
    if (!fstatSync(fileFd).isFile()) throw profilePathError(message);
  } finally {
    closePinnedDescriptor(fileFd);
  }
}

async function commitRuntimeProfileConfig(
  hasConfig: boolean,
  homePin: TrustedDirectoryPin,
  staging: StagingPin,
  allowedUid?: number,
  owner?: TrustedOwner
): Promise<void> {
  verifyStaging(homePin, staging, allowedUid);
  const configPath = path.join(homePin.path, '.config', 'kilo');
  if (!hasConfig) {
    const configFd = openTrustedSubdirectory(
      homePin.fd,
      homePin.path,
      ['.config', 'kilo'],
      allowedUid
    );
    if (configFd === null) return;
    try {
      removeTrustedConfigIfPresent(
        configFd,
        configPath,
        () => verifyStaging(homePin, staging, allowedUid),
        allowedUid
      );
    } finally {
      closePinnedDescriptor(configFd);
    }
    return;
  }
  const homeConfigFd = ensureTrustedSubdirectories(
    homePin.fd,
    homePin.path,
    ['.config', 'kilo'],
    allowedUid,
    owner
  );
  if (homeConfigFd === null) throw profilePathError('Missing profile config directory');
  let stagedConfigFd: number | null = null;
  try {
    stagedConfigFd = openTrustedSubdirectory(staging.fd, staging.path, ['.config', 'kilo']);
    if (stagedConfigFd === null) {
      throw profilePathError('Missing staged profile config directory');
    }
    try {
      assertTrustedConfigFile(
        homeConfigFd,
        configPath,
        'Refusing non-file profile config',
        allowedUid
      );
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    const stagedConfigPath = path.join(staging.path, '.config', 'kilo');
    assertTrustedConfigFile(
      stagedConfigFd,
      stagedConfigPath,
      'Refusing non-file staged profile config'
    );
    verifyStaging(homePin, staging, allowedUid);
    if (owner !== undefined) {
      chownTrustedEntryAt(stagedConfigFd, 'profile.json', owner);
    }
    renameTrustedEntryAt(stagedConfigFd, 'profile.json', homeConfigFd, 'profile.json');
  } finally {
    if (stagedConfigFd !== null) closePinnedDescriptor(stagedConfigFd);
    closePinnedDescriptor(homeConfigFd);
  }
}

async function writeRuntimeProfileConfig(
  staging: StagingPin,
  profile: RuntimeProfile
): Promise<boolean> {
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
  if (Object.keys(config).length === 0) {
    const configFd = openTrustedSubdirectory(staging.fd, staging.path, ['.config', 'kilo']);
    if (configFd === null) return false;
    const configPath = path.join(staging.path, '.config', 'kilo');
    try {
      removeTrustedConfigIfPresent(configFd, configPath);
    } finally {
      closePinnedDescriptor(configFd);
    }
    return false;
  }
  const configFd = ensureTrustedSubdirectories(staging.fd, staging.path, ['.config', 'kilo']);
  if (configFd === null) throw profilePathError('Missing staged config directory');
  try {
    writeTrustedFileAt(configFd, 'profile.json', JSON.stringify(config), {
      createMode: 0o600,
      lexicalParent: path.join(staging.path, '.config', 'kilo'),
    });
  } finally {
    closePinnedDescriptor(configFd);
  }
  return true;
}
