import { writeRuntimeSkills, type RuntimeSkillInstallOptions } from '../runtime-skills.js';
import { existsSync } from 'node:fs';
import fsSync from 'node:fs';
import { describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { kilo2RuntimeEnvironment } from './runtime-harness.js';
import { buildWorktreeKiloEnvironment } from '../control/worktree-runtime.js';
import { prepareKiloFilesystem } from './kilo-runtime.js';
import { buildGitHubReviewBashRules } from '../github-review-publish-config.js';
import { matchesKiloPermissionPattern } from '../../../src/shared/profile-permission-policy.js';
import {
  createRuntimeProfileMaterializer,
  materializeRuntimeProfile,
  profileConfigPath,
  RuntimeProfileMismatchError,
  withRuntimeProfileEnvironment,
} from './runtime-profile.js';
import { closePinnedDescriptor, loadLibc, pinTrustedHome } from './sandbox-files.js';

function requireLibc(): NonNullable<ReturnType<typeof loadLibc>> {
  const libc = loadLibc();
  if (libc === null) throw new Error('libc unavailable');
  return libc;
}

function cName(value: Buffer | string): string {
  return Buffer.isBuffer(value) ? value.toString('utf8').replace(/\0$/, '') : value;
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('Expected operation to reject');
    },
    (error: unknown) => error
  );
}

async function waitForCondition(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function trackOpenDescriptors(options?: {
  openatFailure?: (parentFd: number, name: string) => Error | undefined;
}): { leaked: () => number[]; restore: () => void } {
  const libc = requireLibc();
  const openat = libc.openat.bind(libc);
  const openSync = fsSync.openSync;
  const closeSync = fsSync.closeSync.bind(fsSync);
  const counts = new Map<number, number>();
  const markOpen = (fd: number | string): void => {
    if (typeof fd !== 'number') return;
    counts.set(fd, (counts.get(fd) ?? 0) + 1);
  };
  const openatSpy = spyOn(libc, 'openat').mockImplementation((dirfd, name, flags, mode) => {
    const fd = openat(dirfd, name, flags, mode);
    if (fd >= 0) {
      const failure = options?.openatFailure?.(dirfd, cName(name));
      if (failure !== undefined) {
        closeSync(fd);
        throw failure;
      }
      markOpen(fd);
    }
    return fd;
  });
  const openSpy = spyOn(fsSync, 'openSync').mockImplementation(((...args: unknown[]) => {
    const fd = Reflect.apply(openSync, fsSync, args) as number | string;
    markOpen(fd);
    return fd;
  }) as unknown as typeof fsSync.openSync);
  const closeSpy = spyOn(fsSync, 'closeSync').mockImplementation((fd: number) => {
    const count = counts.get(fd);
    if (count !== undefined) counts.set(fd, count - 1);
    closeSync(fd);
  });
  return {
    leaked: () => [...counts].filter(([, count]) => count > 0).map(([fd]) => fd),
    restore: () => {
      closeSpy.mockRestore();
      openSpy.mockRestore();
      openatSpy.mockRestore();
    },
  };
}

function fdMatchesDirectory(fd: number, expected: { dev: number; ino: number }): boolean {
  try {
    const info = fsSync.fstatSync(fd);
    return info.isDirectory() && info.dev === expected.dev && info.ino === expected.ino;
  } catch {
    return false;
  }
}

function descriptorTargetsDirectory(
  target: string,
  expected: { dev: number; ino: number }
): boolean {
  const match = /^\/(?:proc\/self|dev)\/fd\/(\d+)$/.exec(target);
  if (match === null) return false;
  return fdMatchesDirectory(Number(match[1]), expected);
}

const skillsShProfile = {
  runtimeSkills: [{ name: 'find-skills', source: 'vercel-labs/skills' }],
};

function skillsInstaller(): {
  run: NonNullable<RuntimeSkillInstallOptions['run']>;
  installs: () => number;
} {
  let installs = 0;
  return {
    installs: () => installs,
    run: async (_command, args, options) => {
      installs += 1;
      const name = args[args.indexOf('--skill') + 1]!;
      const directory = path.join(String(options?.env?.HOME), '.agents/skills', name);
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, 'SKILL.md'), `# ${name}`);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
}

function blockingInstaller(): {
  run: NonNullable<RuntimeSkillInstallOptions['run']>;
  started: Promise<void>;
  release: () => void;
  installs: () => number;
} {
  let installs = 0;
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    installs: () => installs,
    run: async (_command, args, options) => {
      installs += 1;
      started.resolve();
      await Promise.race([
        released.promise,
        new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => reject(options.signal?.reason ?? new Error('aborted')),
            { once: true }
          );
        }),
      ]);
      options?.signal?.throwIfAborted();
      const name = args[args.indexOf('--skill') + 1]!;
      const directory = path.join(String(options?.env?.HOME), '.agents/skills', name);
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, 'SKILL.md'), `# ${name}`);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    release: () => released.resolve(),
    started: started.promise,
  };
}

const previousProfile = {
  runtimeSkills: [{ name: 'previous', rawMarkdown: 'Keep me' }],
  runtimeAgents: [{ slug: 'previous-agent', name: 'Previous agent', config: {} }],
  kiloCommands: [{ name: 'previous-command', template: 'Previous command' }],
};

const nextProfile = {
  runtimeSkills: [{ name: 'next', rawMarkdown: 'Next' }],
  runtimeAgents: [{ slug: 'next-agent', name: 'Next agent', config: {} }],
  kiloCommands: [{ name: 'next-command', template: 'Next command' }],
};

type AgentEntries = Record<string, Record<string, unknown>>;

async function readAgentEntries(home: string): Promise<AgentEntries> {
  const config = JSON.parse(await fs.readFile(profileConfigPath(home), 'utf8')) as {
    agent: AgentEntries;
  };
  return config.agent;
}

async function expectPreviousProfile(home: string, previousConfig: string): Promise<void> {
  expect(await fs.readFile(path.join(home, '.kilocode/skills/previous/SKILL.md'), 'utf8')).toBe(
    'Keep me'
  );
  expect(existsSync(path.join(home, '.kilocode/skills/next'))).toBe(false);
  expect(await fs.readFile(profileConfigPath(home), 'utf8')).toBe(previousConfig);
}

describe('runtime profile materialization', () => {
  it('shares profile rules and rematerializes them before a restored runtime starts', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    try {
      const profile = {
        runtimeInstructions: [
          { name: 'profile-proof', content: 'SYNTHETIC_ENABLED_PROFILE_INSTRUCTION' },
        ],
      };
      const owner = createRuntimeProfileMaterializer();
      await owner.materialize(home, profile);
      const file = path.join(home, '.kilocode/rules/profile-proof.md');
      await fs.writeFile(file, 'shared-runtime-file');
      await owner.materialize(home, profile);
      expect(await fs.readFile(file, 'utf8')).toBe('shared-runtime-file');
      expect(
        await captureRejection(
          owner.materialize(home, {
            runtimeInstructions: [
              { name: 'different-profile', content: 'Do not isolate a sibling' },
            ],
          })
        )
      ).toBeInstanceOf(RuntimeProfileMismatchError);

      // A new wrapper restores the stored workspace profile, not a chat-local config.
      await createRuntimeProfileMaterializer().materialize(home, profile);
      const v1 = buildWorktreeKiloEnvironment(
        '/workspace',
        home,
        {
          scopeId: 'synthetic-scope',
          token: 'synthetic-token',
          targets: {
            backendBaseUrl: 'http://localhost:1',
            providerBaseUrl: 'http://localhost:1',
            sessionIngestBaseUrl: 'http://localhost:1',
          },
        },
        {},
        {}
      );
      await prepareKiloFilesystem(v1, path.join(home, 'workspace'));
      expect(JSON.parse(v1.KILO_CONFIG_CONTENT).instructions).toBeUndefined();
      const v2 = kilo2RuntimeEnvironment(v1);
      expect(JSON.parse(v2.KILO_CONFIG_CONTENT).instructions).toEqual([
        path.join(home, '.kilocode/rules/*.md'),
      ]);
      expect(await fs.readFile(file, 'utf8')).toBe(profile.runtimeInstructions[0].content);
      expect((await fs.readdir(path.dirname(file))).sort()).toEqual([
        'cloud-agent.md',
        'profile-proof.md',
      ]);
      expect(v2.KILO_CONFIG).toBeUndefined();
      await createRuntimeProfileMaterializer().materialize(home, {});
      expect((await fs.readdir(path.dirname(file))).sort()).toEqual(['cloud-agent.md']);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
  it('writes large valid command templates to disk without expanding process env', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-'));
    try {
      const profile = { kiloCommands: [{ name: 'long-review', template: 'x'.repeat(100_000) }] };
      await materializeRuntimeProfile(home, profile);
      const env = withRuntimeProfileEnvironment(
        { HOME: home, KILO_CONFIG_CONTENT: '{"provider":{}}' },
        profile
      );
      expect(env.KILO_CONFIG_CONTENT).toBe('{"provider":{}}');
      expect(env.KILO_CONFIG).toBe(profileConfigPath(home));
      expect(
        JSON.parse(await fs.readFile(env.KILO_CONFIG, 'utf8')).command['long-review'].template
      ).toBe(profile.kiloCommands[0].template);
      expect((await fs.stat(env.KILO_CONFIG)).mode & 0o777).toBe(0o600);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('applies built-in agent overrides without forcing a mode', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-'));
    try {
      await materializeRuntimeProfile(home, {
        builtinAgents: {
          explore: { model: 'anthropic/claude-haiku-4.5' },
          compaction: { model: 'anthropic/claude-haiku-4.5', variant: 'low' },
          plan: { disable: true },
        },
        runtimeAgents: [{ slug: 'reviewer', name: 'Reviewer', config: {} }],
      });
      const config = JSON.parse(await fs.readFile(profileConfigPath(home), 'utf8')) as {
        agent: Record<string, Record<string, unknown>>;
      };
      expect(config.agent.explore).toEqual({ model: 'kilo/anthropic/claude-haiku-4.5' });
      expect(config.agent.compaction).toEqual({
        model: 'kilo/anthropic/claude-haiku-4.5',
        variant: 'low',
      });
      expect(config.agent.plan).toEqual({ disable: true });
      expect(config.agent.reviewer).toEqual({ mode: 'primary' });
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('replaces stale skill companion files and clears absent profile artifacts on a restored home', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-'));
    try {
      await materializeRuntimeProfile(home, {
        runtimeSkills: [{ name: 'review', rawMarkdown: 'old', files: { 'obsolete.txt': 'stale' } }],
        runtimeAgents: [{ slug: 'reviewer', name: 'Reviewer', config: {} }],
      });
      await materializeRuntimeProfile(home, {
        runtimeSkills: [{ name: 'review', rawMarkdown: 'new' }],
      });
      expect(await fs.readFile(path.join(home, '.kilocode/skills/review/SKILL.md'), 'utf8')).toBe(
        'new'
      );
      expect(existsSync(path.join(home, '.kilocode/skills/review/obsolete.txt'))).toBe(false);
      expect(existsSync(profileConfigPath(home))).toBe(false);
      await materializeRuntimeProfile(home, {});
      expect(existsSync(path.join(home, '.kilocode/skills/review/SKILL.md'))).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('rematerializes a profile when the restored skills directory cannot be renamed', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-'));
    try {
      await createRuntimeProfileMaterializer().materialize(home, previousProfile);
      const skills = path.join(home, '.kilocode', 'skills');
      const libc = requireLibc();
      const rename = libc.renameat.bind(libc);
      const renameSpy = spyOn(libc, 'renameat').mockImplementation(
        (fromFd, fromName, toFd, toName) => {
          if (cName(fromName) === 'skills' && cName(toName) === 'previous-skills') {
            throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
          }
          return rename(fromFd, fromName, toFd, toName);
        }
      );
      try {
        await createRuntimeProfileMaterializer().materialize(home, nextProfile);
      } finally {
        renameSpy.mockRestore();
      }
      expect(await fs.readFile(path.join(skills, 'next', 'SKILL.md'), 'utf8')).toBe('Next');
      expect(existsSync(path.join(skills, 'previous'))).toBe(false);
      expect((await fs.readdir(home)).some(name => name.startsWith('.profile-'))).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe('runtime profile preparation failures', () => {
  it.each([
    ['a non-empty new config', nextProfile],
    ['an empty new config', { runtimeSkills: nextProfile.runtimeSkills }],
  ] as const)(
    'keeps the previous profile when the skills replacement fails with %s',
    async (_label, next) => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-'));
      try {
        await materializeRuntimeProfile(home, previousProfile);
        const previousConfig = await fs.readFile(profileConfigPath(home), 'utf8');
        const libc = requireLibc();
        const rename = libc.renameat.bind(libc);
        const replacementError = new Error('replacement failed');
        const renameSpy = spyOn(libc, 'renameat').mockImplementation(
          (fromFd, fromName, toFd, toName) => {
            if (cName(toName) === 'skills' && cName(fromName) !== 'previous-skills') {
              throw replacementError;
            }
            return rename(fromFd, fromName, toFd, toName);
          }
        );
        try {
          expect(await captureRejection(materializeRuntimeProfile(home, next))).toBe(
            replacementError
          );
        } finally {
          renameSpy.mockRestore();
        }
        await expectPreviousProfile(home, previousConfig);
        expect((await fs.readdir(home)).some(name => name.startsWith('.profile-'))).toBe(false);
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    }
  );

  it('keeps the previous profile when preparation is aborted after the skills swap', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-'));
    const controller = new AbortController();
    try {
      await materializeRuntimeProfile(home, previousProfile);
      const previousConfig = await fs.readFile(profileConfigPath(home), 'utf8');
      const libc = requireLibc();
      const rename = libc.renameat.bind(libc);
      const renameSpy = spyOn(libc, 'renameat').mockImplementation(
        (fromFd, fromName, toFd, toName) => {
          if (cName(toName) === 'skills' && cName(fromName) !== 'previous-skills') {
            controller.abort(new Error('stopped'));
          }
          return rename(fromFd, fromName, toFd, toName);
        }
      );
      try {
        expect(
          await captureRejection(
            materializeRuntimeProfile(home, nextProfile, { signal: controller.signal })
          )
        ).toMatchObject({ message: 'stopped' });
      } finally {
        renameSpy.mockRestore();
      }
      await expectPreviousProfile(home, previousConfig);
      expect((await fs.readdir(home)).some(name => name.startsWith('.profile-'))).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it.each(['a writable directory', 'a restored directory'] as const)(
    'rolls back skills from %s when the new config fails',
    async directory => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-'));
      try {
        await materializeRuntimeProfile(home, previousProfile);
        const previousConfig = await fs.readFile(profileConfigPath(home), 'utf8');
        const libc = requireLibc();
        const rename = libc.renameat.bind(libc);
        const configError = new Error('config commit failed');
        const renameSpy = spyOn(libc, 'renameat').mockImplementation(
          (fromFd, fromName, toFd, toName) => {
            if (
              directory === 'a restored directory' &&
              cName(fromName) === 'skills' &&
              cName(toName) === 'previous-skills'
            ) {
              throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
            }
            if (cName(toName) === 'profile.json') throw configError;
            return rename(fromFd, fromName, toFd, toName);
          }
        );
        try {
          expect(await captureRejection(materializeRuntimeProfile(home, nextProfile))).toBe(
            configError
          );
        } finally {
          renameSpy.mockRestore();
        }
        await expectPreviousProfile(home, previousConfig);
        expect((await fs.readdir(home)).some(name => name.startsWith('.profile-'))).toBe(false);
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    }
  );

  it('keeps the previous profile when deleting the config for an empty new profile fails', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-'));
    try {
      await materializeRuntimeProfile(home, previousProfile);
      const previousConfig = await fs.readFile(profileConfigPath(home), 'utf8');
      const libc = requireLibc();
      const unlink = libc.unlinkat.bind(libc);
      const configError = new Error('config deletion failed');
      const removeSpy = spyOn(libc, 'unlinkat').mockImplementation((dirFd, name, flags) => {
        if (cName(name) === 'profile.json') throw configError;
        return unlink(dirFd, name, flags);
      });
      try {
        expect(
          await captureRejection(
            materializeRuntimeProfile(home, {
              runtimeSkills: nextProfile.runtimeSkills,
            })
          )
        ).toBe(configError);
      } finally {
        removeSpy.mockRestore();
      }
      await expectPreviousProfile(home, previousConfig);
      expect((await fs.readdir(home)).some(name => name.startsWith('.profile-'))).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('removes the new skills when a config commit fails without previous skills', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-'));
    try {
      const config = profileConfigPath(home);
      const libc = requireLibc();
      const rename = libc.renameat.bind(libc);
      const configError = new Error('config commit failed');
      const renameSpy = spyOn(libc, 'renameat').mockImplementation(
        (fromFd, fromName, toFd, toName) => {
          if (cName(toName) === 'profile.json') throw configError;
          return rename(fromFd, fromName, toFd, toName);
        }
      );
      try {
        expect(await captureRejection(materializeRuntimeProfile(home, nextProfile))).toBe(
          configError
        );
      } finally {
        renameSpy.mockRestore();
      }
      expect(existsSync(path.join(home, '.kilocode/skills/next'))).toBe(false);
      expect(existsSync(config)).toBe(false);
      expect((await fs.readdir(home)).some(name => name.startsWith('.profile-'))).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe('workspace profile single-flight', () => {
  it('installs one profile for concurrent siblings and fans progress out to both', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-shared-'));
    try {
      const materializer = createRuntimeProfileMaterializer();
      const installer = skillsInstaller();
      const progressA: string[] = [];
      const progressB: string[] = [];
      await Promise.all([
        materializer.materialize(home, skillsShProfile, {
          run: installer.run,
          onProgress: detail => progressA.push(detail),
        }),
        materializer.materialize(home, skillsShProfile, {
          run: installer.run,
          onProgress: detail => progressB.push(detail),
        }),
      ]);
      expect(installer.installs()).toBe(1);
      expect(progressA.some(detail => detail.includes('Installing skills.sh skill'))).toBe(true);
      expect(progressB.some(detail => detail.includes('Installing skills.sh skill'))).toBe(true);
      expect(
        await fs.readFile(path.join(home, '.kilocode/skills/find-skills/SKILL.md'), 'utf8')
      ).toBe('# find-skills');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('reuses a successful profile for later siblings in the same HOME', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-sequential-'));
    try {
      const materializer = createRuntimeProfileMaterializer();
      const installer = skillsInstaller();
      await materializer.materialize(home, skillsShProfile, { run: installer.run });
      await materializer.materialize(home, skillsShProfile, { run: installer.run });
      expect(installer.installs()).toBe(1);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('keeps the shared install running when one sibling releases', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-release-'));
    const controller = new AbortController();
    const installer = blockingInstaller();
    try {
      const materializer = createRuntimeProfileMaterializer();
      const released = materializer.materialize(home, skillsShProfile, {
        run: installer.run,
        signal: controller.signal,
      });
      await installer.started;
      const sibling = materializer.materialize(home, skillsShProfile, { run: installer.run });

      controller.abort(new Error('released'));
      expect(await captureRejection(released)).toMatchObject({ message: 'released' });
      installer.release();
      await sibling;
      expect(installer.installs()).toBe(1);
      expect(
        await fs.readFile(path.join(home, '.kilocode/skills/find-skills/SKILL.md'), 'utf8')
      ).toBe('# find-skills');
    } finally {
      installer.release();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('aborts the shared install when the last sibling releases, then retries the next attach', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-abort-'));
    try {
      const materializer = createRuntimeProfileMaterializer();
      const installer = blockingInstaller();
      const first = new AbortController();
      const second = new AbortController();
      const a = captureRejection(
        materializer.materialize(home, skillsShProfile, {
          run: installer.run,
          signal: first.signal,
        })
      );
      await installer.started;
      const b = captureRejection(
        materializer.materialize(home, skillsShProfile, {
          run: installer.run,
          signal: second.signal,
        })
      );

      first.abort(new Error('first released'));
      second.abort(new Error('second released'));
      expect(await a).toMatchObject({ message: 'first released' });
      expect(await b).toMatchObject({ message: 'second released' });

      const retry = skillsInstaller();
      await materializer.materialize(home, skillsShProfile, { run: retry.run });
      expect(installer.installs()).toBe(1);
      expect(retry.installs()).toBe(1);
      expect(
        await fs.readFile(path.join(home, '.kilocode/skills/find-skills/SKILL.md'), 'utf8')
      ).toBe('# find-skills');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('does not pin a HOME when the last sibling releases during the final commit', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-commit-abort-'));
    const controller = new AbortController();
    const libc = requireLibc();
    const rename = libc.renameat.bind(libc);
    const commit = spyOn(libc, 'renameat').mockImplementation((fromFd, fromName, toFd, toName) => {
      if (cName(toName) === 'profile.json') controller.abort(new Error('released'));
      return rename(fromFd, fromName, toFd, toName);
    });
    try {
      const materializer = createRuntimeProfileMaterializer();
      expect(
        await captureRejection(
          materializer.materialize(home, previousProfile, { signal: controller.signal })
        )
      ).toMatchObject({ message: 'released' });
      commit.mockRestore();
      materializer.release(home);
      // Queues behind the aborted write, so the aborted install has settled.
      await materializeRuntimeProfile(home, previousProfile);
      await Bun.sleep(0);
      await materializer.materialize(home, nextProfile);
      expect(await fs.readFile(path.join(home, '.kilocode/skills/next/SKILL.md'), 'utf8')).toBe(
        'Next'
      );
    } finally {
      commit.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('retries the next attach after a failed installation', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-retry-'));
    try {
      const materializer = createRuntimeProfileMaterializer();
      let fail = true;
      let attempts = 0;
      const run: NonNullable<RuntimeSkillInstallOptions['run']> = async (
        _command,
        args,
        options
      ) => {
        attempts += 1;
        if (fail) return { exitCode: 1, stdout: '', stderr: 'install failed' };
        const name = args[args.indexOf('--skill') + 1]!;
        const directory = path.join(String(options?.env?.HOME), '.agents/skills', name);
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'SKILL.md'), `# ${name}`);
        return { exitCode: 0, stdout: '', stderr: '' };
      };

      expect(
        await captureRejection(materializer.materialize(home, skillsShProfile, { run }))
      ).toBeDefined();
      fail = false;
      await materializer.materialize(home, skillsShProfile, { run });
      expect(attempts).toBe(3);
      expect(
        await fs.readFile(path.join(home, '.kilocode/skills/find-skills/SKILL.md'), 'utf8')
      ).toBe('# find-skills');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('keeps distinct HOME directories isolated', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-homes-'));
    const homeA = path.join(root, 'a');
    const homeB = path.join(root, 'b');
    try {
      const materializer = createRuntimeProfileMaterializer();
      const installer = skillsInstaller();
      await materializer.materialize(homeA, skillsShProfile, { run: installer.run });
      await materializer.materialize(homeB, skillsShProfile, { run: installer.run });
      expect(installer.installs()).toBe(2);
      expect(
        await fs.readFile(path.join(homeA, '.kilocode/skills/find-skills/SKILL.md'), 'utf8')
      ).toBe('# find-skills');
      expect(
        await fs.readFile(path.join(homeB, '.kilocode/skills/find-skills/SKILL.md'), 'utf8')
      ).toBe('# find-skills');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a different profile on an already configured HOME without overwriting it', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-mismatch-'));
    try {
      const materializer = createRuntimeProfileMaterializer();
      await materializer.materialize(home, {
        runtimeSkills: [{ name: 'first', rawMarkdown: 'First' }],
      });
      expect(
        await captureRejection(
          materializer.materialize(home, {
            runtimeSkills: [{ name: 'second', rawMarkdown: 'Second' }],
          })
        )
      ).toBeInstanceOf(RuntimeProfileMismatchError);
      expect(await captureRejection(materializer.materialize(home, {}))).toBeInstanceOf(
        RuntimeProfileMismatchError
      );
      expect(await fs.readFile(path.join(home, '.kilocode/skills/first/SKILL.md'), 'utf8')).toBe(
        'First'
      );
      expect(existsSync(path.join(home, '.kilocode/skills/second'))).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('caches an empty profile as the canonical workspace configuration', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-empty-'));
    const staging = spyOn(fs, 'mkdtemp');
    try {
      const materializer = createRuntimeProfileMaterializer();
      await materializer.materialize(home, {});
      await materializer.materialize(home, {});
      expect(staging).toHaveBeenCalledTimes(1);
      expect(
        await captureRejection(materializer.materialize(home, skillsShProfile))
      ).toBeInstanceOf(RuntimeProfileMismatchError);
      expect(staging).toHaveBeenCalledTimes(1);
    } finally {
      staging.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('keeps a completed profile cached when its waiter aborts afterwards', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-late-abort-'));
    const controller = new AbortController();
    try {
      const materializer = createRuntimeProfileMaterializer();
      const installer = skillsInstaller();
      await materializer.materialize(home, skillsShProfile, {
        run: installer.run,
        signal: controller.signal,
      });
      controller.abort(new Error('late release'));
      await materializer.materialize(home, skillsShProfile, { run: installer.run });
      expect(installer.installs()).toBe(1);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('reuses the profile for the same config after release', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-idle-same-'));
    try {
      const materializer = createRuntimeProfileMaterializer();
      const installer = skillsInstaller();
      await materializer.materialize(home, skillsShProfile, { run: installer.run });
      materializer.release(home);
      await materializer.materialize(home, skillsShProfile, { run: installer.run });
      expect(installer.installs()).toBe(1);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('reinstalls a changed profile after release', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-idle-changed-'));
    try {
      const materializer = createRuntimeProfileMaterializer();
      await materializer.materialize(home, {
        runtimeSkills: [{ name: 'first', rawMarkdown: 'First' }],
      });
      materializer.release(home);
      await materializer.materialize(home, {
        runtimeSkills: [{ name: 'second', rawMarkdown: 'Second' }],
      });
      expect(await fs.readFile(path.join(home, '.kilocode/skills/second/SKILL.md'), 'utf8')).toBe(
        'Second'
      );
      expect(existsSync(path.join(home, '.kilocode/skills/first'))).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe('legacy skill writing', () => {
  it('skips unsafe companion files while keeping the skill and its safe files', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-'));
    try {
      await writeRuntimeSkills(home, [
        {
          name: 'review',
          rawMarkdown: '# Review',
          files: {
            '../outside.txt': 'unsafe',
            'SKILL.md': 'override',
            './SKILL.md': 'override',
            './skill.md': 'override',
            'a/./SKILL.md': 'override',
            '.': 'empty name',
            'A.md': 'first',
            'a.md': 'second',
            '': 'empty path',
            ['x'.repeat(201)]: 'overlong path',
            ['x'.repeat(200)]: 'valid boundary',
            'nested/guide.txt': 'safe',
          },
        },
      ]);
      const skillDir = path.join(home, '.kilocode/skills/review');
      expect(await fs.readFile(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe('# Review');
      expect(await fs.readFile(path.join(skillDir, 'A.md'), 'utf8')).toBe('first');
      expect((await fs.readdir(skillDir)).filter(name => name.toLowerCase() === 'a.md')).toEqual([
        'A.md',
      ]);
      expect(await fs.readFile(path.join(skillDir, 'nested/guide.txt'), 'utf8')).toBe('safe');
      expect(await fs.readFile(path.join(skillDir, 'x'.repeat(200)), 'utf8')).toBe(
        'valid boundary'
      );
      expect(existsSync(path.join(skillDir, 'x'.repeat(201)))).toBe(false);
      expect(existsSync(path.join(home, '.kilocode/skills/outside.txt'))).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe('runtime profile session policy scope', () => {
  const agent = {
    slug: 'reviewer',
    name: 'Reviewer',
    config: { permission: { edit: 'allow', bash: { '*': 'allow' } } },
  };

  it('writes the agent entry as given when the session states no command policy', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-scope-'));
    try {
      await materializeRuntimeProfile(home, {
        permission: { question: 'deny' },
        runtimeAgents: [agent],
      });
      expect((await readAgentEntries(home)).reviewer?.permission).toEqual(agent.config.permission);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('shares one materialization across a question-only and a policy-free session', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-scope-'));
    try {
      const materializer = createRuntimeProfileMaterializer();
      await materializer.materialize(home, {
        permission: { question: 'deny' },
        runtimeAgents: [agent],
      });
      // A sibling without any permission map sees the same written entries.
      await materializer.materialize(home, { runtimeAgents: [agent] });
      expect((await readAgentEntries(home)).reviewer?.permission).toEqual(agent.config.permission);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('composes the publisher rules a review session writes into the same map', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-scope-'));
    try {
      const publicationAllow = 'gh api repos/*/issues/*/comments --input*';
      await materializeRuntimeProfile(home, {
        permission: { edit: 'deny', bash: { [publicationAllow]: 'allow' } },
        githubReviewTarget: {
          repo: 'acme/widgets',
          pullRequestNumber: 42,
          appType: 'standard',
          botUserId: '42',
        },
        runtimeAgents: [
          {
            slug: 'reviewer',
            name: 'Reviewer',
            config: { permission: { bash: { [publicationAllow]: 'allow' } } },
          },
        ],
      });
      const written = (await readAgentEntries(home)).reviewer?.permission as Record<
        string,
        Record<string, string>
      >;
      const bash = written.bash ?? {};
      expect(bash[publicationAllow]).toBe('allow');
      const publisherRule = Object.keys(buildGitHubReviewBashRules()).find(pattern =>
        matchesKiloPermissionPattern(publicationAllow, pattern)
      );
      expect(publisherRule).toBeDefined();
      // The publisher rule is written after the allowance, so it decides the
      // command the allowance covers.
      const keys = Object.keys(bash);
      expect(keys.indexOf(publisherRule ?? '')).toBeGreaterThan(keys.indexOf(publicationAllow));
      let verdict: string | undefined;
      for (const [pattern, action] of Object.entries(bash)) {
        if (
          matchesKiloPermissionPattern(
            'gh api repos/acme/widgets/issues/7/comments --input payload.json',
            pattern
          )
        ) {
          verdict = action;
        }
      }
      expect(verdict).toBe('deny');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe('runtime profile permission narrowing', () => {
  it('writes an agent entry bounded by the session policy', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-permission-'));
    try {
      await materializeRuntimeProfile(home, {
        permission: { edit: 'deny', bash: { '*': 'deny', 'git log *': 'allow' } },
        runtimeAgents: [
          {
            slug: 'reviewer',
            name: 'Reviewer',
            config: { permission: { edit: 'allow', bash: { '*': 'allow' } } },
          },
        ],
      });
      const entries = await readAgentEntries(home);
      const permission = entries.reviewer?.permission as Record<string, unknown> | undefined;
      expect(permission?.edit).not.toBe('allow');
      const bash = permission?.bash as Record<string, unknown> | undefined;
      expect(bash?.['*']).not.toBe('allow');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('keeps a runtime agent denial that is stricter than the session', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-permission-'));
    try {
      await materializeRuntimeProfile(home, {
        permission: { bash: { '*': 'allow', 'rm *': 'deny' } },
        runtimeAgents: [
          {
            slug: 'reviewer',
            name: 'Reviewer',
            config: {
              permission: { bash: { 'git push': 'deny', 'npm *': 'allow' } },
            },
          },
        ],
      });
      const entries = await readAgentEntries(home);
      // The agent's own denial survives, and the allowance for a pattern the
      // session does not write is dropped, so this differs from the agent map.
      expect(entries.reviewer?.permission).toEqual({
        bash: { 'git push': 'deny' },
      });
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('writes the agent permission verbatim when the session has no permission map', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-permission-'));
    const permission = { edit: 'allow', bash: { '*': 'deny', 'git log *': 'allow' } };
    try {
      await materializeRuntimeProfile(home, {
        runtimeAgents: [{ slug: 'reviewer', name: 'Reviewer', config: { permission } }],
      });
      const entries = await readAgentEntries(home);
      expect(entries.reviewer?.permission).toEqual(permission);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('omits the permission key when the session policy leaves no entry', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-permission-'));
    try {
      await materializeRuntimeProfile(home, {
        permission: { edit: 'deny' },
        runtimeAgents: [
          {
            slug: 'reviewer',
            name: 'Reviewer',
            config: { mode: 'subagent', permission: { edit: 'allow' } },
          },
        ],
      });
      const entries = await readAgentEntries(home);
      expect(entries.reviewer).toEqual({ mode: 'subagent' });
      expect('permission' in (entries.reviewer ?? {})).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('bounds an agent entry by the permission map the session runs with', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-permission-'));
    try {
      await materializeRuntimeProfile(home, {
        permission: { edit: 'deny', bash: { '*': 'deny', 'git log *': 'allow' } },
        runtimeAgents: [
          {
            slug: 'reviewer',
            name: 'Reviewer',
            config: {
              permission: { cron_create: 'allow', edit: 'allow', bash: { '*': 'allow' } },
            },
          },
        ],
      });
      const entries = await readAgentEntries(home);
      const permission = entries.reviewer?.permission as Record<string, unknown> | undefined;
      expect(permission).not.toHaveProperty('cron_create');
      expect(permission?.edit).not.toBe('allow');
      const bash = permission?.bash as Record<string, unknown> | undefined;
      expect(bash?.['*']).not.toBe('allow');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe('runtime profile trusted staging', () => {
  const profile = {
    runtimeAgents: [{ slug: 'trusted-agent', name: 'Trusted agent', config: {} }],
  };

  it('rejects a symlinked HOME without writing through it', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-symlink-home-'));
    try {
      const target = path.join(root, 'target');
      await fs.mkdir(target);
      const home = path.join(root, 'home');
      await fs.symlink(target, home);
      const error = await captureRejection(materializeRuntimeProfile(home, profile));
      expect(error).toMatchObject({ code: 'ELOOP' });
      expect(await fs.readdir(target)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects non-sticky writable ancestors and writable HOMEs', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-untrusted-'));
    try {
      const shared = path.join(root, 'shared');
      await fs.mkdir(shared);
      await fs.chmod(shared, 0o777);
      const nestedHome = path.join(shared, 'home');
      await fs.mkdir(nestedHome);
      expect(await captureRejection(materializeRuntimeProfile(nestedHome, profile))).toMatchObject({
        code: 'EACCES',
      });

      const stickyHome = path.join(root, 'sticky-home');
      await fs.mkdir(stickyHome);
      await fs.chmod(stickyHome, 0o1777);
      expect(await captureRejection(materializeRuntimeProfile(stickyHome, profile))).toMatchObject({
        code: 'EACCES',
      });
    } finally {
      await fs.chmod(path.join(root, 'shared'), 0o700).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects symlinked internal config directories under HOME', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-symlink-config-'));
    try {
      const home = path.join(root, 'home');
      const outside = path.join(root, 'outside');
      await fs.mkdir(home);
      await fs.mkdir(outside);
      await fs.symlink(outside, path.join(home, '.config'));
      expect(await captureRejection(materializeRuntimeProfile(home, profile))).toMatchObject({
        code: 'ELOOP',
      });
      expect(await fs.readdir(outside)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects the filesystem root and parent traversal as HOME', async () => {
    let rootError: unknown;
    try {
      const pin = pinTrustedHome('/');
      closePinnedDescriptor(pin.fd);
    } catch (error) {
      rootError = error;
    }
    expect(rootError).toMatchObject({
      code: 'EACCES',
      message: 'Refusing filesystem root as home',
    });
    expect(await captureRejection(materializeRuntimeProfile('/tmp/../', profile))).toMatchObject({
      code: 'EACCES',
    });
  });

  it('does not remove an unverified staging path when it is replaced after creation', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-unverified-staging-'));
    try {
      const home = path.join(root, 'home');
      const outside = path.join(root, 'outside');
      await fs.mkdir(home);
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, 'keep.txt'), 'Keep');
      const realMkdtemp = fs.mkdtemp.bind(fs);
      const realRm = fs.rm.bind(fs);
      let stagingPath = '';
      const mkdtempSpy = spyOn(fs, 'mkdtemp').mockImplementation((async (prefix: string) => {
        const created = await realMkdtemp(prefix);
        stagingPath = created;
        await realRm(created, { recursive: true, force: true });
        await fs.symlink(outside, created);
        return created;
      }) as unknown as typeof fs.mkdtemp);
      const rmSpy = spyOn(fs, 'rm').mockImplementation((target, options) =>
        realRm(target, options)
      );
      try {
        const error = await captureRejection(materializeRuntimeProfile(home, profile));
        expect(error).toMatchObject({ code: 'ELOOP' });
        expect(stagingPath).not.toBe('');
        expect(rmSpy.mock.calls.some(([target]) => target === stagingPath)).toBe(false);
        expect(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('Keep');
      } finally {
        mkdtempSpy.mockRestore();
        rmSpy.mockRestore();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not delete through a symlinked .kilocode during rollback', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-rollback-link-'));
    try {
      const home = path.join(root, 'home');
      const outside = path.join(root, 'outside');
      const kilocode = path.join(home, '.kilocode');
      const moved = path.join(root, 'moved-kilocode');
      await fs.mkdir(home);
      await fs.mkdir(path.join(outside, 'skills'), { recursive: true });
      await fs.writeFile(path.join(outside, 'skills', 'keep.txt'), 'Keep');
      await materializeRuntimeProfile(home, previousProfile);
      const libc = requireLibc();
      const rename = libc.renameat.bind(libc);
      const configError = new Error('config commit failed');
      const renameSpy = spyOn(libc, 'renameat').mockImplementation(
        (fromFd, fromName, toFd, toName) => {
          if (cName(toName) === 'profile.json') {
            fsSync.renameSync(kilocode, moved);
            fsSync.symlinkSync(outside, kilocode);
            throw configError;
          }
          return rename(fromFd, fromName, toFd, toName);
        }
      );
      try {
        const error = await captureRejection(materializeRuntimeProfile(home, nextProfile));
        expect(error).toBeInstanceOf(AggregateError);
        expect(
          (error as AggregateError).errors.some(
            item => (item as { code?: string } | undefined)?.code === 'ELOOP'
          )
        ).toBe(true);
        expect(await fs.readFile(path.join(outside, 'skills', 'keep.txt'), 'utf8')).toBe('Keep');
        expect(existsSync(path.join(outside, 'skills', 'next'))).toBe(false);
      } finally {
        renameSpy.mockRestore();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects replacing HOME during async skill installation', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-race-'));
    try {
      const home = path.join(root, 'home');
      const moved = path.join(root, 'moved-home');
      await fs.mkdir(home);
      let swapped = false;
      const run: NonNullable<RuntimeSkillInstallOptions['run']> = async (
        _command,
        args,
        options
      ) => {
        await fs.rename(home, moved);
        await fs.symlink(moved, home);
        swapped = true;
        const name = args[args.indexOf('--skill') + 1]!;
        const directory = path.join(String(options?.env?.HOME), '.agents/skills', name);
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'SKILL.md'), `# ${name}`);
        return { exitCode: 0, stdout: '', stderr: '' };
      };
      const error = await captureRejection(
        materializeRuntimeProfile(
          home,
          { runtimeSkills: [{ name: 'race', source: 'vercel-labs/skills' }] },
          { run }
        )
      );
      expect(swapped).toBe(true);
      expect(error).toMatchObject({ code: 'ELOOP' });
      expect(existsSync(profileConfigPath(moved))).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects pnpm cache directories with parent traversal before resolving', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-cache-traversal-'));
    try {
      const home = path.join(root, 'home');
      const outside = path.join(root, 'outside');
      await fs.mkdir(home);
      await fs.mkdir(outside);
      await fs.symlink(outside, path.join(home, 'link'));
      const installer = skillsInstaller();
      const error = await captureRejection(
        materializeRuntimeProfile(home, skillsShProfile, {
          run: installer.run,
          pnpmCacheDir: `${home}${path.sep}link${path.sep}..${path.sep}cache`,
        })
      );
      expect(error).toMatchObject({ code: 'EACCES' });
      expect(installer.installs()).toBe(0);
      expect(await fs.readdir(outside)).toEqual([]);
      expect(existsSync(path.join(home, 'cache'))).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects HOME and ancestor directories as pnpm cache roots', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-cache-roots-'));
    try {
      const home = path.join(root, 'home');
      await fs.mkdir(home);
      const installer = skillsInstaller();
      for (const pnpmCacheDir of [home, root]) {
        expect(
          await captureRejection(
            materializeRuntimeProfile(home, skillsShProfile, {
              run: installer.run,
              pnpmCacheDir,
            })
          )
        ).toMatchObject({ code: 'EACCES' });
      }
      expect(installer.installs()).toBe(0);
      expect(await fs.readdir(root)).toEqual(['home']);
      expect(await fs.readdir(home)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('prunes expired cache entries after a failed remote install', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-cache-prune-'));
    try {
      const cacheDir = path.join(home, '.cache', 'kilo', 'runtime-skills-pnpm');
      const expired = path.join(cacheDir, 'expired.bin');
      await fs.mkdir(cacheDir, { recursive: true });
      await fs.writeFile(expired, 'old');
      const past = new Date(Date.now() - 60 * 60 * 1_000);
      await fs.utimes(expired, past, past);
      const error = await captureRejection(
        materializeRuntimeProfile(home, skillsShProfile, {
          pnpmCacheDir: cacheDir,
          pnpmCacheTtlMs: 60_000,
          run: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
        })
      );
      expect(error).toMatchObject({
        message: expect.stringContaining('Failed to install skills.sh skill'),
      });
      await waitForCondition(() => !existsSync(expired));
      expect(existsSync(expired)).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('returns successful materializations before gated cache maintenance and closes pinned descriptors', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-cache-gated-'));
    const cacheDir = path.join(home, '.cache', 'kilo', 'runtime-skills-pnpm');
    const expired = path.join(cacheDir, 'expired.bin');
    const maintenanceStarted = Promise.withResolvers<void>();
    const releaseMaintenance = Promise.withResolvers<void>();
    let gated = false;
    let opendirSpy: { mockRestore: () => void } | undefined;
    const tracker = trackOpenDescriptors();
    try {
      await fs.mkdir(cacheDir, { recursive: true });
      await fs.writeFile(expired, 'old');
      const past = new Date(Date.now() - 60 * 60 * 1_000);
      await fs.utimes(expired, past, past);
      const cacheInfo = fsSync.statSync(cacheDir);
      const cacheIdentity = { dev: cacheInfo.dev, ino: cacheInfo.ino };
      const originalOpendir = fs.opendir.bind(fs);
      opendirSpy = spyOn(fs, 'opendir').mockImplementation(((
        ...args: unknown[]
      ): Promise<unknown> => {
        const target = typeof args[0] === 'string' ? args[0] : undefined;
        if (!gated && target !== undefined && descriptorTargetsDirectory(target, cacheIdentity)) {
          gated = true;
          maintenanceStarted.resolve();
          return releaseMaintenance.promise.then(
            () => Reflect.apply(originalOpendir, fs, args) as Promise<unknown>
          );
        }
        return Reflect.apply(originalOpendir, fs, args) as Promise<unknown>;
      }) as unknown as typeof fs.opendir);
      const installer = skillsInstaller();
      const materializing = materializeRuntimeProfile(home, skillsShProfile, {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60_000,
        run: installer.run,
      });
      await maintenanceStarted.promise;
      const outcome = await Promise.race([
        materializing.then(() => 'materialized'),
        new Promise<'pending'>(resolve => setTimeout(() => resolve('pending'), 1_000)),
      ]);
      expect(outcome).toBe('materialized');
      expect(installer.installs()).toBe(1);
      expect(existsSync(expired)).toBe(true);
      releaseMaintenance.resolve();
      await waitForCondition(() => !existsSync(expired));
      expect(existsSync(expired)).toBe(false);
      await waitForCondition(() => tracker.leaked().length === 0);
      expect(tracker.leaked()).toEqual([]);
    } finally {
      releaseMaintenance.resolve();
      tracker.restore();
      opendirSpy?.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('rejects symlinked and untrusted pnpm cache directories', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-cache-untrusted-'));
    const shared = path.join(root, 'shared');
    try {
      const home = path.join(root, 'home');
      const outside = path.join(root, 'outside');
      await fs.mkdir(home);
      await fs.mkdir(outside);
      await fs.mkdir(shared);
      await fs.chmod(shared, 0o777);
      const cacheLink = path.join(home, 'cache');
      await fs.symlink(outside, cacheLink);
      const installer = skillsInstaller();
      expect(
        await captureRejection(
          materializeRuntimeProfile(home, skillsShProfile, {
            run: installer.run,
            pnpmCacheDir: cacheLink,
          })
        )
      ).toMatchObject({ code: 'ELOOP' });
      expect(
        await captureRejection(
          materializeRuntimeProfile(home, skillsShProfile, {
            run: installer.run,
            pnpmCacheDir: shared,
          })
        )
      ).toMatchObject({ code: 'EACCES' });
      expect(installer.installs()).toBe(0);
      expect(await fs.readdir(outside)).toEqual([]);
      expect(await fs.readdir(shared)).toEqual([]);
    } finally {
      await fs.chmod(shared, 0o700).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('preserves the rollback AggregateError when HOME is replaced during rollback', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-rollback-home-'));
    try {
      const home = path.join(root, 'home');
      const moved = path.join(root, 'moved-home');
      await materializeRuntimeProfile(home, previousProfile);
      const libc = requireLibc();
      const rename = libc.renameat.bind(libc);
      const configError = new Error('config commit failed');
      const renameSpy = spyOn(libc, 'renameat').mockImplementation(
        (fromFd, fromName, toFd, toName) => {
          if (cName(toName) === 'profile.json') {
            fsSync.renameSync(home, moved);
            fsSync.symlinkSync(moved, home);
            throw configError;
          }
          return rename(fromFd, fromName, toFd, toName);
        }
      );
      try {
        const error = await captureRejection(materializeRuntimeProfile(home, nextProfile));
        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors[0]).toBe(configError);
        expect(
          (error as AggregateError).errors.some(
            item => (item as { code?: string } | undefined)?.code === 'ELOOP'
          )
        ).toBe(true);
      } finally {
        renameSpy.mockRestore();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('closes descriptors when the home skills directory cannot be opened during swap', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-swap-close-'));
    try {
      await materializeRuntimeProfile(home, {
        runtimeSkills: [{ name: 'previous', rawMarkdown: 'Keep me' }],
      });
      const homeInfo = await fs.stat(home);
      const failure = new Error('home skills unavailable');
      let homeKilocodeOpens = 0;
      const tracker = trackOpenDescriptors({
        openatFailure: (parentFd, name) => {
          if (name !== '.kilocode' || !fdMatchesDirectory(parentFd, homeInfo)) return undefined;
          homeKilocodeOpens += 1;
          return homeKilocodeOpens === 5 ? failure : undefined;
        },
      });
      try {
        const error = await captureRejection(
          materializeRuntimeProfile(home, {
            runtimeSkills: [{ name: 'next', rawMarkdown: 'Next' }],
          })
        );
        expect(error).toBe(failure);
        expect(tracker.leaked()).toEqual([]);
      } finally {
        tracker.restore();
      }
      expect(await fs.readFile(path.join(home, '.kilocode/skills/previous/SKILL.md'), 'utf8')).toBe(
        'Keep me'
      );
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('closes descriptors when the staged config directory cannot be opened during commit', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-commit-close-'));
    try {
      const failure = new Error('staged config unavailable');
      let configOpens = 0;
      const tracker = trackOpenDescriptors({
        openatFailure: (_parentFd, name) => {
          if (name !== '.config') return undefined;
          configOpens += 1;
          return configOpens === 3 ? failure : undefined;
        },
      });
      try {
        const error = await captureRejection(
          materializeRuntimeProfile(home, {
            kiloCommands: [{ name: 'review', template: 'Review' }],
          })
        );
        expect(error).toBe(failure);
        expect(tracker.leaked()).toEqual([]);
      } finally {
        tracker.restore();
      }
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('assigns trustedOwner to rematerialized skills, instructions, manifest, and profile config without following symlinks', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-profile-owner-'));
    const uid = typeof process.geteuid === 'function' ? process.geteuid() : 0;
    const gid = typeof process.getegid === 'function' ? process.getegid() : 0;
    const trustedOwner = { uid, gid };
    const libc = requireLibc();
    const fchownSpy = spyOn(fsSync, 'fchownSync');
    const fchownatSpy = spyOn(libc, 'fchownat');
    try {
      await materializeRuntimeProfile(
        home,
        {
          runtimeSkills: [
            {
              name: 'my-skill',
              rawMarkdown: '# Skill\nBody\n',
            },
          ],
          runtimeInstructions: [{ name: 'team-rules', content: '# Team rules\n' }],
          kiloCommands: [{ name: 'review', template: 'Review' }],
        },
        { trustedUid: uid, trustedOwner }
      );

      expect(fchownSpy.mock.calls.length).toBeGreaterThan(0);
      for (const [, calledUid, calledGid] of fchownSpy.mock.calls) {
        expect(calledUid).toBe(uid);
        expect(calledGid).toBe(gid);
      }
      const chownedNames = fchownatSpy.mock.calls.map(([, name]) => cName(name));
      expect(chownedNames).toContain('SKILL.md');
      expect(chownedNames).toContain('profile.json');
      expect(await fs.readFile(path.join(home, '.kilocode/skills/my-skill/SKILL.md'), 'utf8')).toBe(
        '# Skill\nBody\n'
      );
      expect(await fs.readFile(path.join(home, '.kilocode/rules/team-rules.md'), 'utf8')).toBe(
        '# Team rules\n'
      );
      expect(
        JSON.parse(
          await fs.readFile(path.join(home, '.kilocode/profile-instructions.json'), 'utf8')
        )
      ).toEqual(['team-rules.md']);
      expect(JSON.parse(await fs.readFile(profileConfigPath(home), 'utf8'))).toMatchObject({
        command: { review: { template: 'Review' } },
      });
    } finally {
      fchownSpy.mockRestore();
      fchownatSpy.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
