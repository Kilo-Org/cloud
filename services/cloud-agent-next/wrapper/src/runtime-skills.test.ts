import { describe, expect, it, spyOn } from 'bun:test';
import fsSync, { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { closePinnedDescriptor, loadLibc } from './control-plane/sandbox-files.js';
import { materializeRuntimeProfile } from './control-plane/runtime-profile.js';
import {
  invalidateRuntimeSkillsPnpmCache,
  MAX_PNPM_CACHE_WALK_CONCURRENCY,
  waitForRuntimeSkillsPnpmCacheMaintenance,
  writeRuntimeSkills,
} from './runtime-skills.js';
import type { ExecResult, ProcessOptions } from './utils.js';

const success: ExecResult = { exitCode: 0, stdout: '', stderr: '' };

function requireLibc(): NonNullable<ReturnType<typeof loadLibc>> {
  const libc = loadLibc();
  if (libc === null) throw new Error('libc unavailable');
  return libc;
}

function cName(value: Buffer | string): string {
  return Buffer.isBuffer(value) ? value.toString('utf8').replace(/\0$/, '') : value;
}

function blockCachePrune(cacheDir: string): {
  pruneStarted: PromiseWithResolvers<void>;
  releasePrune: PromiseWithResolvers<void>;
  restore: () => void;
} {
  const pruneStarted = Promise.withResolvers<void>();
  const releasePrune = Promise.withResolvers<void>();
  let blocked = false;
  const originalReaddir = fs.readdir.bind(fs);
  const readdirSpy = spyOn(fs, 'readdir').mockImplementation((async (
    target: string | Buffer | URL,
    options?: unknown
  ) => {
    if (!blocked && path.resolve(String(target)) === path.resolve(cacheDir)) {
      blocked = true;
      pruneStarted.resolve();
      await releasePrune.promise;
    }
    return originalReaddir(target, options as never);
  }) as unknown as typeof fs.readdir);
  return { pruneStarted, releasePrune, restore: () => readdirSpy.mockRestore() };
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('Expected operation to reject');
    },
    (error: unknown) => error
  );
}

async function installFixture(options?: ProcessOptions): Promise<void> {
  const home = options?.env?.HOME;
  if (!home) throw new Error('Missing isolated installation home');
  const directory = path.join(home, '.agents/skills/find-skills');
  await fs.mkdir(path.join(directory, 'scripts'), { recursive: true });
  await fs.writeFile(path.join(directory, 'SKILL.md'), '# Find skills');
  await fs.writeFile(path.join(directory, 'scripts/find.sh'), 'exit 0', { mode: 0o755 });
}

async function installNamedFixture(
  options: ProcessOptions | undefined,
  name: string
): Promise<void> {
  const home = options?.env?.HOME;
  if (!home) throw new Error('Missing isolated installation home');
  const directory = path.join(home, '.agents/skills', name);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'SKILL.md'), `# ${name}`);
}

describe('skills.sh container installation', () => {
  it.each([false, true])(
    'preserves previous skills when replacement fails and rollback failure is %s',
    async rollbackFails => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-rollback-'));
      try {
        await materializeRuntimeProfile(home, {
          runtimeSkills: [{ name: 'previous', rawMarkdown: 'Keep me' }],
        });
        const skills = path.join(home, '.kilocode', 'skills');
        const libc = requireLibc();
        const rename = libc.renameat.bind(libc);
        const replacementError = new Error('replacement failed');
        const rollbackError = new Error('rollback failed');
        const renameSpy = spyOn(libc, 'renameat').mockImplementation(
          (fromFd, fromName, toFd, toName) => {
            if (cName(toName) === 'skills') {
              if (cName(fromName) === 'previous-skills') {
                if (rollbackFails) throw rollbackError;
              } else {
                throw replacementError;
              }
            }
            return rename(fromFd, fromName, toFd, toName);
          }
        );
        try {
          const replacing = materializeRuntimeProfile(home, {
            runtimeSkills: [{ name: 'next', rawMarkdown: 'Next' }],
          });
          if (rollbackFails) {
            expect(await captureRejection(replacing)).toMatchObject({
              errors: [replacementError, rollbackError],
              message: expect.stringContaining('backup preserved at'),
            });
          } else {
            expect(await captureRejection(replacing)).toBe(replacementError);
          }
        } finally {
          renameSpy.mockRestore();
        }
        const staging = (await fs.readdir(home)).filter(name => name.startsWith('.profile-'));
        expect(staging).toHaveLength(rollbackFails ? 1 : 0);
        const previousSkills = rollbackFails
          ? path.join(home, staging[0], 'previous-skills')
          : skills;
        expect(await fs.readFile(path.join(previousSkills, 'previous', 'SKILL.md'), 'utf8')).toBe(
          'Keep me'
        );
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    }
  );

  it('keeps previous skills when writing the profile config fails', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-config-'));
    try {
      await materializeRuntimeProfile(home, {
        runtimeSkills: [{ name: 'previous', rawMarkdown: 'Keep me' }],
      });
      const config = path.join(home, '.config', 'kilo', 'profile.json');
      await fs.mkdir(config, { recursive: true });
      expect(
        await captureRejection(
          materializeRuntimeProfile(home, {
            runtimeSkills: [{ name: 'next', rawMarkdown: 'Next' }],
            kiloCommands: [{ name: 'review', template: 'Review' }],
          })
        )
      ).toMatchObject({ code: 'EISDIR' });
      expect(await fs.readFile(path.join(home, '.kilocode/skills/previous/SKILL.md'), 'utf8')).toBe(
        'Keep me'
      );
      expect(existsSync(path.join(home, '.kilocode/skills/next'))).toBe(false);
      expect((await fs.readdir(home)).some(name => name.startsWith('.profile-'))).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('preserves live skills until installation succeeds, then replaces them with the full bundle', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const calls: Array<{ command: string; args: string[]; options?: ProcessOptions }> = [];
    const progress: string[] = [];
    try {
      await materializeRuntimeProfile(home, {
        runtimeSkills: [{ name: 'stale', rawMarkdown: 'obsolete' }],
      });
      await materializeRuntimeProfile(
        home,
        {
          runtimeSkills: [
            { name: 'find-skills', source: 'vercel-labs/skills' },
            { name: 'review', rawMarkdown: '# Review' },
          ],
        },
        {
          pnpmCacheDir: path.join(home, 'pnpm-cache'),
          onProgress: detail => progress.push(detail),
          run: async (command, args, options) => {
            calls.push({ command, args, options });
            expect(existsSync(path.join(home, '.kilocode/skills/stale'))).toBe(true);
            await installFixture(options);
            return success;
          },
        }
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].command).toBe('pnpm');
      expect(calls[0].args).toEqual([
        'dlx',
        'skills@1.7.4',
        'add',
        'vercel-labs/skills',
        '--skill',
        'find-skills',
        '--global',
        '--agent',
        'kilo',
        '--copy',
        '--yes',
      ]);
      expect(calls[0].options?.inheritEnv).toBe(false);
      expect(calls[0].options?.env).toMatchObject({
        CI: '1',
        DISABLE_TELEMETRY: '1',
        GIT_TERMINAL_PROMPT: '0',
      });
      expect(calls[0].options?.env?.KILOCODE_TOKEN).toBeUndefined();
      expect(calls[0].options?.env?.GITHUB_TOKEN).toBeUndefined();
      expect(calls[0].options?.timeoutMs).toBe(60_000);
      expect(calls[0].options?.cwd).not.toBe(home);
      expect(existsSync(calls[0].options?.cwd ?? '')).toBe(false);
      expect(progress[0]).toContain('vercel-labs/skills@find-skills');
      expect(existsSync(path.join(home, '.kilocode/skills/stale'))).toBe(false);
      expect(
        await fs.readFile(path.join(home, '.kilocode/skills/find-skills/SKILL.md'), 'utf8')
      ).toBe('# Find skills');
      expect(
        await fs.readFile(path.join(home, '.kilocode/skills/find-skills/scripts/find.sh'), 'utf8')
      ).toBe('exit 0');
      expect(
        (await fs.stat(path.join(home, '.kilocode/skills/find-skills/scripts/find.sh'))).mode &
          0o111
      ).toBe(0o111);
      expect(await fs.readFile(path.join(home, '.kilocode/skills/review/SKILL.md'), 'utf8')).toBe(
        '# Review'
      );
      await materializeRuntimeProfile(home, {});
      expect(existsSync(path.join(home, '.kilocode/skills/find-skills'))).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('retries a transient install failure once', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    let attempts = 0;
    try {
      await writeRuntimeSkills(home, [{ name: 'find-skills', source: 'vercel-labs/skills' }], {
        pnpmCacheDir: path.join(home, 'pnpm-cache'),
        run: async (_command, _args, options) => {
          attempts++;
          if (attempts === 1) return { ...success, exitCode: 1 };
          await installFixture(options);
          return success;
        },
      });
      expect(attempts).toBe(2);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('fails after two attempts without leaking installer output', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    let attempts = 0;
    let staging: string | undefined;
    const progress: string[] = [];
    try {
      expect(
        await captureRejection(
          writeRuntimeSkills(home, [{ name: 'find-skills', source: 'vercel-labs/skills' }], {
            pnpmCacheDir: path.join(home, 'pnpm-cache'),
            onProgress: detail => progress.push(detail),
            run: async (_command, _args, options) => {
              attempts++;
              staging = options?.cwd;
              return { ...success, exitCode: 1, stderr: 'do-not-expose-this-output' };
            },
          })
        )
      ).toMatchObject({
        message:
          'Failed to install skills.sh skill vercel-labs/skills@find-skills: termination nonzero exit, exit code 1',
      });
      expect(attempts).toBe(2);
      expect(progress.at(-1)).toBe(
        'Failed to install skills.sh skill vercel-labs/skills@find-skills'
      );
      expect(existsSync(staging ?? '')).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('fails promptly when the CLI does not install the selected skill', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    let attempts = 0;
    try {
      expect(
        await captureRejection(
          writeRuntimeSkills(home, [{ name: 'find-skills', source: 'vercel-labs/skills' }], {
            pnpmCacheDir: path.join(home, 'pnpm-cache'),
            run: async () => {
              attempts++;
              return success;
            },
          })
        )
      ).toMatchObject({ message: expect.stringContaining('did not install a SKILL.md') });
      expect(attempts).toBe(1);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('rejects a symlinked installed skill directory', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-link-'));
    const home = path.join(root, 'home');
    const outside = path.join(root, 'outside');
    await fs.mkdir(home);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'SKILL.md'), '# Outside');
    try {
      const error = await captureRejection(
        materializeRuntimeProfile(
          home,
          { runtimeSkills: [{ name: 'find-skills', source: 'vercel-labs/skills' }] },
          {
            pnpmCacheDir: path.join(home, 'pnpm-cache'),
            run: async (_command, args, options) => {
              const name = args[args.indexOf('--skill') + 1]!;
              const directory = path.join(String(options?.env?.HOME), '.agents/skills', name);
              await fs.mkdir(path.dirname(directory), { recursive: true });
              await fs.symlink(outside, directory);
              return success;
            },
          }
        )
      );
      expect(error).toMatchObject({ code: 'ELOOP' });
      expect(existsSync(path.join(home, '.kilocode/skills/find-skills'))).toBe(false);
      expect(await fs.readFile(path.join(outside, 'SKILL.md'), 'utf8')).toBe('# Outside');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a symlinked installer .agents directory', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-agents-link-'));
    const home = path.join(root, 'home');
    const outside = path.join(root, 'outside');
    await fs.mkdir(home);
    await fs.mkdir(path.join(outside, 'skills', 'find-skills'), { recursive: true });
    await fs.writeFile(path.join(outside, 'skills', 'find-skills', 'SKILL.md'), '# Outside');
    try {
      const error = await captureRejection(
        materializeRuntimeProfile(
          home,
          { runtimeSkills: [{ name: 'find-skills', source: 'vercel-labs/skills' }] },
          {
            pnpmCacheDir: path.join(home, 'pnpm-cache'),
            run: async (_command, _args, options) => {
              const installerHome = String(options?.env?.HOME);
              await fs.mkdir(path.join(installerHome, '.agents'), { recursive: true });
              await fs.rm(path.join(installerHome, '.agents'), { recursive: true, force: true });
              await fs.symlink(outside, path.join(installerHome, '.agents'));
              return success;
            },
          }
        )
      );
      expect(error).toMatchObject({ code: 'ELOOP' });
      expect(existsSync(path.join(home, '.kilocode/skills/find-skills'))).toBe(false);
      expect(
        await fs.readFile(path.join(outside, 'skills', 'find-skills', 'SKILL.md'), 'utf8')
      ).toBe('# Outside');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('releases the pnpm cache when installer temp cleanup fails', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cleanup-fail-'));
    const cacheDir = path.join(home, 'pnpm-cache');
    const expired = path.join(cacheDir, 'expired.bin');
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(expired, 'old');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    await fs.utimes(expired, twoHoursAgo, twoHoursAgo);
    const originalRm = fs.rm.bind(fs);
    let failedCleanup: string | undefined;
    const rmSpy = spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith('profile-skills-')) {
        failedCleanup = String(target);
        throw new Error('temp cleanup failed');
      }
      return originalRm(target, options);
    });
    try {
      const error = await captureRejection(
        writeRuntimeSkills(home, [{ name: 'find-skills', source: 'vercel-labs/skills' }], {
          pnpmCacheDir: cacheDir,
          pnpmCacheTtlMs: 60 * 60 * 1_000,
          run: async (_command, args, options) => {
            await installNamedFixture(options, args[5]);
            return success;
          },
        })
      );
      expect(error).toMatchObject({ message: 'temp cleanup failed' });
      expect(failedCleanup).toBeDefined();
      await waitForRuntimeSkillsPnpmCacheMaintenance(cacheDir);
      expect(existsSync(expired)).toBe(false);
    } finally {
      rmSpy.mockRestore();
      if (failedCleanup !== undefined) {
        await originalRm(failedCleanup, { recursive: true, force: true }).catch(() => undefined);
      }
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('preserves the installation error and closes the skill descriptor when cleanup fails', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cleanup-order-'));
    const cacheDir = path.join(home, 'pnpm-cache');
    const homeFd = fsSync.openSync(home, fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY);
    const libc = requireLibc();
    const openat = libc.openat.bind(libc);
    let skillsFd: number | undefined;
    const openatSpy = spyOn(libc, 'openat').mockImplementation((dirfd, name, flags, mode) => {
      const fd = openat(dirfd, name, flags, mode);
      if (fd >= 0 && skillsFd === undefined && cName(name) === 'skills') skillsFd = fd;
      return fd;
    });
    const closed = new Set<number>();
    const closeSync = fsSync.closeSync.bind(fsSync);
    const closeSpy = spyOn(fsSync, 'closeSync').mockImplementation((fd: number) => {
      closed.add(fd);
      return closeSync(fd);
    });
    const originalRm = fs.rm.bind(fs);
    let failedCleanup: string | undefined;
    const rmSpy = spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith('profile-skills-')) {
        failedCleanup = String(target);
        throw new Error('temp cleanup failed');
      }
      return originalRm(target, options);
    });
    try {
      const error = await captureRejection(
        writeRuntimeSkills(home, [{ name: 'find-skills', source: 'vercel-labs/skills' }], {
          homeFd,
          pnpmCacheDir: cacheDir,
          run: async () => ({ ...success, exitCode: 1 }),
        })
      );
      expect(error).toMatchObject({
        message: expect.stringContaining(
          'Failed to install skills.sh skill vercel-labs/skills@find-skills'
        ),
      });
      expect(skillsFd).toBeDefined();
      expect(closed.has(skillsFd ?? -1)).toBe(true);
      expect(failedCleanup).toBeDefined();
    } finally {
      rmSpy.mockRestore();
      openatSpy.mockRestore();
      closeSpy.mockRestore();
      if (failedCleanup !== undefined) {
        await originalRm(failedCleanup, { recursive: true, force: true }).catch(() => undefined);
      }
      closePinnedDescriptor(homeFd);
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('does not retry an aborted installation', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const controller = new AbortController();
    let attempts = 0;
    try {
      expect(
        await captureRejection(
          writeRuntimeSkills(home, [{ name: 'find-skills', source: 'vercel-labs/skills' }], {
            signal: controller.signal,
            pnpmCacheDir: path.join(home, 'pnpm-cache'),
            run: async () => {
              attempts++;
              controller.abort(new Error('session stopped'));
              return success;
            },
          })
        )
      ).toMatchObject({ message: 'session stopped' });
      expect(attempts).toBe(1);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('preserves intercept CA configuration without exposing runtime credentials', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const previousCa = process.env.NODE_EXTRA_CA_CERTS;
    const previousToken = process.env.KILOCODE_TOKEN;
    process.env.NODE_EXTRA_CA_CERTS = '/test/intercept-ca.pem';
    process.env.KILOCODE_TOKEN = 'must-not-reach-installer';
    try {
      await writeRuntimeSkills(home, [{ name: 'find-skills', source: 'vercel-labs/skills' }], {
        pnpmCacheDir: path.join(home, 'pnpm-cache'),
        run: async (_command, _args, options) => {
          expect(options?.env?.NODE_EXTRA_CA_CERTS).toBe('/test/intercept-ca.pem');
          expect(options?.env?.KILOCODE_TOKEN).toBeUndefined();
          await installFixture(options);
          return success;
        },
      });
    } finally {
      if (previousCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
      else process.env.NODE_EXTRA_CA_CERTS = previousCa;
      if (previousToken === undefined) delete process.env.KILOCODE_TOKEN;
      else process.env.KILOCODE_TOKEN = previousToken;
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('isolates each distinct remote skill in its own ephemeral installer home', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const homes: string[] = [];
    const cwds: string[] = [];
    try {
      await writeRuntimeSkills(
        home,
        [
          { name: 'find-skills', source: 'vercel-labs/skills' },
          { name: 'code-review', source: 'acme/skills' },
        ],
        {
          pnpmCacheDir: path.join(home, 'pnpm-cache'),
          run: async (_command, args, options) => {
            const installerHome = options?.env?.HOME;
            if (!installerHome) throw new Error('Missing isolated installation home');
            homes.push(installerHome);
            cwds.push(options?.cwd ?? '');
            expect(existsSync(installerHome)).toBe(true);
            await installNamedFixture(options, args[5]);
            return success;
          },
        }
      );
      expect(homes).toHaveLength(2);
      expect(new Set(homes).size).toBe(2);
      expect(cwds).toEqual(homes);
      for (const installerHome of homes) {
        expect(installerHome).not.toBe(home);
        expect(path.dirname(installerHome)).toBe(path.dirname(homes[0]));
        expect(existsSync(installerHome)).toBe(false);
      }
      expect(existsSync(path.dirname(homes[0]))).toBe(false);
      expect(
        await fs.readFile(path.join(home, '.kilocode/skills/find-skills/SKILL.md'), 'utf8')
      ).toBe('# find-skills');
      expect(
        await fs.readFile(path.join(home, '.kilocode/skills/code-review/SKILL.md'), 'utf8')
      ).toBe('# code-review');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('installs distinct remote skills concurrently up to the bounded limit', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const skills = Array.from({ length: 6 }, (_, index) => ({
      name: `skill-${index}`,
      source: `acme/skills-${index}`,
    }));
    let active = 0;
    let maxActive = 0;
    const fourStarted = Promise.withResolvers<void>();
    try {
      await writeRuntimeSkills(home, skills, {
        pnpmCacheDir: path.join(home, 'pnpm-cache'),
        run: async (_command, args, options) => {
          active++;
          maxActive = Math.max(maxActive, active);
          try {
            if (active >= 4) fourStarted.resolve();
            await fourStarted.promise;
            await installNamedFixture(options, args[5]);
            return success;
          } finally {
            active--;
          }
        },
      });
      expect(maxActive).toBe(4);
      for (const skill of skills) {
        expect(
          await fs.readFile(path.join(home, `.kilocode/skills/${skill.name}/SKILL.md`), 'utf8')
        ).toBe(`# ${skill.name}`);
      }
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('reuses a persistent pnpm cache across batches and supports invalidation', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const environments: NodeJS.ProcessEnv[] = [];
    try {
      const run = async (_command: string, args: string[], options?: ProcessOptions) => {
        const env = options?.env;
        if (env?.XDG_CACHE_HOME === undefined) throw new Error('Missing pnpm cache root');
        environments.push(env);
        await fs.writeFile(path.join(env.XDG_CACHE_HOME, 'marker'), 'cached');
        await installNamedFixture(options, args[5]);
        return success;
      };
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        run,
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60_000,
      });
      await writeRuntimeSkills(home, [{ name: 'second', source: 'acme/second' }], {
        run,
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60_000,
      });
      expect(environments).toHaveLength(2);
      for (const env of environments) {
        expect(env.XDG_CACHE_HOME).toBe(path.resolve(cacheDir));
        expect(env.pnpm_config_cache_dir).toBe(path.join(path.resolve(cacheDir), 'pnpm-cache'));
        expect(env.pnpm_config_store_dir).toBe(path.join(path.resolve(cacheDir), 'pnpm-store'));
        expect(env.pnpm_config_dlx_cache_max_age).toBe('1');
        expect(env.XDG_CACHE_HOME).not.toBe(env.HOME);
      }
      expect(await fs.readFile(path.join(cacheDir, 'marker'), 'utf8')).toBe('cached');
      await invalidateRuntimeSkillsPnpmCache(cacheDir);
      expect(existsSync(cacheDir)).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('prunes expired and oversized pnpm cache entries after installs finish', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const run = async (_command: string, args: string[], options?: ProcessOptions) => {
      await installNamedFixture(options, args[5]);
      return success;
    };
    try {
      const expired = path.join(cacheDir, 'expired.bin');
      const recent = path.join(cacheDir, 'recent.bin');
      await fs.writeFile(expired, 'old');
      await fs.writeFile(recent, 'new');
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000);
      await fs.utimes(expired, twoHoursAgo, twoHoursAgo);
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        run,
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
      });
      await waitForRuntimeSkillsPnpmCacheMaintenance(cacheDir);
      expect(existsSync(expired)).toBe(false);
      expect(existsSync(recent)).toBe(true);

      const older = path.join(cacheDir, 'older.bin');
      const newer = path.join(cacheDir, 'newer.bin');
      await fs.writeFile(older, '111111');
      await fs.writeFile(newer, '222222');
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1_000);
      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1_000);
      await fs.utimes(older, oneHourAgo, oneHourAgo);
      await fs.utimes(newer, tenMinutesAgo, tenMinutesAgo);
      await writeRuntimeSkills(home, [{ name: 'second', source: 'acme/second' }], {
        run,
        pnpmCacheDir: cacheDir,
        pnpmCacheMaxBytes: 10,
        pnpmCacheTtlMs: 24 * 60 * 60 * 1_000,
      });
      await waitForRuntimeSkillsPnpmCacheMaintenance(cacheDir);
      const remaining = await Promise.all(
        (await fs.readdir(cacheDir)).map(
          async name => (await fs.stat(path.join(cacheDir, name))).size
        )
      );
      expect(remaining.reduce((total, size) => total + size, 0)).toBeLessThanOrEqual(10);
      expect(existsSync(older)).toBe(false);
      expect(existsSync(newer)).toBe(true);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('prunes whole dlx entries without corrupting their package trees', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const run = async (_command: string, args: string[], options?: ProcessOptions) => {
      await installNamedFixture(options, args[5]);
      return success;
    };
    try {
      const staleEntry = path.join(cacheDir, 'pnpm-cache', 'dlx', 'stale-hash');
      const freshEntry = path.join(cacheDir, 'pnpm-cache', 'dlx', 'fresh-hash');
      const staleManifest = path.join(staleEntry, 'node_modules', '.pnpm', 'SKILL.md');
      const stalePackage = path.join(staleEntry, 'node_modules', '.pnpm', 'package.json');
      const freshManifest = path.join(freshEntry, 'node_modules', '.pnpm', 'SKILL.md');
      const emptyEntry = path.join(cacheDir, 'pnpm-cache', 'dlx', 'empty-hash');
      await fs.mkdir(path.dirname(staleManifest), { recursive: true });
      await fs.mkdir(path.dirname(freshManifest), { recursive: true });
      await fs.mkdir(emptyEntry, { recursive: true });
      await fs.writeFile(staleManifest, 'stale');
      await fs.writeFile(stalePackage, 'stale-sibling');
      await fs.writeFile(freshManifest, 'fresh');
      const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1_000);
      await fs.utimes(staleManifest, twoDaysAgo, twoDaysAgo);
      await fs.utimes(stalePackage, twoDaysAgo, twoDaysAgo);
      await fs.utimes(emptyEntry, twoDaysAgo, twoDaysAgo);
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        run,
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 24 * 60 * 60 * 1_000,
      });
      await waitForRuntimeSkillsPnpmCacheMaintenance(cacheDir);
      expect(existsSync(staleEntry)).toBe(false);
      expect(existsSync(emptyEntry)).toBe(false);
      expect(existsSync(freshEntry)).toBe(true);
      expect(await fs.readFile(freshManifest, 'utf8')).toBe('fresh');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('never follows symlinks while measuring or deleting cache entries', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-outside-'));
    const run = async (_command: string, args: string[], options?: ProcessOptions) => {
      await installNamedFixture(options, args[5]);
      return success;
    };
    try {
      await fs.writeFile(path.join(outside, 'keep.txt'), 'keep');
      const linkEntry = path.join(cacheDir, 'pnpm-cache', 'dlx', 'linked-entry');
      await fs.mkdir(path.dirname(linkEntry), { recursive: true });
      await fs.symlink(outside, linkEntry);
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000);
      fsSync.lutimesSync(linkEntry, twoHoursAgo, twoHoursAgo);
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        run,
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
      });
      await waitForRuntimeSkillsPnpmCacheMaintenance(cacheDir);
      expect(existsSync(linkEntry)).toBe(false);
      expect(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('completes a successful install before blocked background cache pruning finishes', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const expired = path.join(cacheDir, 'expired.bin');
    const run = async (_command: string, args: string[], options?: ProcessOptions) => {
      await installNamedFixture(options, args[5]);
      return success;
    };
    await fs.writeFile(expired, 'old');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    await fs.utimes(expired, twoHoursAgo, twoHoursAgo);
    const gate = blockCachePrune(cacheDir);
    let installation: Promise<void> | undefined;
    try {
      installation = writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        run,
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
      });
      await gate.pruneStarted.promise;
      const outcome = await Promise.race([
        installation.then(() => 'fulfilled'),
        new Promise<string>(resolve => setTimeout(() => resolve('blocked'), 1_000)),
      ]);
      expect(outcome).toBe('fulfilled');
      expect(existsSync(expired)).toBe(true);
      gate.releasePrune.resolve();
      await installation;
      await waitForRuntimeSkillsPnpmCacheMaintenance(cacheDir);
      expect(existsSync(expired)).toBe(false);
    } finally {
      gate.releasePrune.resolve();
      gate.restore();
      await installation?.catch(() => undefined);
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('defers later acquisitions until background maintenance finishes', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const expired = path.join(cacheDir, 'expired.bin');
    await fs.writeFile(expired, 'old');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    await fs.utimes(expired, twoHoursAgo, twoHoursAgo);
    const firstRun = async (_command: string, args: string[], options?: ProcessOptions) => {
      await installNamedFixture(options, args[5]);
      return success;
    };
    const gate = blockCachePrune(cacheDir);
    let first: Promise<void> | undefined;
    let second: Promise<void> | undefined;
    try {
      first = writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        run: firstRun,
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
      });
      await gate.pruneStarted.promise;
      let secondSawExpired: boolean | undefined;
      const secondRunStarted = Promise.withResolvers<void>();
      second = writeRuntimeSkills(home, [{ name: 'second', source: 'acme/second' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run: async (_command, args, options) => {
          secondSawExpired = existsSync(expired);
          secondRunStarted.resolve();
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      const startedBeforeRelease = await Promise.race([
        secondRunStarted.promise.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 50)),
      ]);
      expect(startedBeforeRelease).toBe(false);
      gate.releasePrune.resolve();
      await first;
      await secondRunStarted.promise;
      expect(secondSawExpired).toBe(false);
      await second;
      await waitForRuntimeSkillsPnpmCacheMaintenance(cacheDir);
    } finally {
      gate.releasePrune.resolve();
      gate.restore();
      await first?.catch(() => undefined);
      await second?.catch(() => undefined);
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('waits for background maintenance before invalidating the cache', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const run = async (_command: string, args: string[], options?: ProcessOptions) => {
      await installNamedFixture(options, args[5]);
      return success;
    };
    const gate = blockCachePrune(cacheDir);
    let first: Promise<void> | undefined;
    try {
      first = writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        run,
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
      });
      await gate.pruneStarted.promise;
      let invalidated = false;
      const invalidation = invalidateRuntimeSkillsPnpmCache(cacheDir).then(() => {
        invalidated = true;
      });
      await new Promise<void>(resolve => setTimeout(resolve, 50));
      expect(invalidated).toBe(false);
      expect(existsSync(cacheDir)).toBe(true);
      gate.releasePrune.resolve();
      await first;
      await invalidation;
      expect(invalidated).toBe(true);
      expect(existsSync(cacheDir)).toBe(false);
    } finally {
      gate.releasePrune.resolve();
      gate.restore();
      await first?.catch(() => undefined);
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('retains an owned pinned descriptor for deferred cache maintenance', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const expired = path.join(cacheDir, 'expired.bin');
    const run = async (_command: string, args: string[], options?: ProcessOptions) => {
      await installNamedFixture(options, args[5]);
      return success;
    };
    await fs.writeFile(expired, 'old');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    await fs.utimes(expired, twoHoursAgo, twoHoursAgo);
    let cacheFd: number | undefined = fsSync.openSync(
      cacheDir,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    const gate = blockCachePrune(cacheDir);
    let installation: Promise<void> | undefined;
    try {
      installation = writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        run,
        pnpmCacheDir: cacheDir,
        pnpmCacheFd: cacheFd,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
      });
      await gate.pruneStarted.promise;
      const outcome = await Promise.race([
        installation.then(() => 'fulfilled'),
        new Promise<string>(resolve => setTimeout(() => resolve('blocked'), 1_000)),
      ]);
      expect(outcome).toBe('fulfilled');
      closePinnedDescriptor(cacheFd);
      cacheFd = undefined;
      expect(existsSync(expired)).toBe(true);
      gate.releasePrune.resolve();
      await waitForRuntimeSkillsPnpmCacheMaintenance(cacheDir);
      expect(existsSync(expired)).toBe(false);
    } finally {
      gate.releasePrune.resolve();
      gate.restore();
      if (cacheFd !== undefined) closePinnedDescriptor(cacheFd);
      await installation?.catch(() => undefined);
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('bounds cache traversal concurrency and lstats each entry root once', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const dlxDir = path.join(cacheDir, 'pnpm-cache', 'dlx');
    const entryRoots: string[] = [];
    const nestedPaths: string[] = [];
    for (let index = 0; index < 40; index++) {
      const entryRoot = path.join(dlxDir, `entry-${index}`);
      let packageDir = path.join(entryRoot, 'node_modules', '.pnpm', 'pkg');
      await fs.mkdir(packageDir, { recursive: true });
      await fs.writeFile(path.join(packageDir, 'SKILL.md'), 'skill');
      entryRoots.push(entryRoot);
      nestedPaths.push(packageDir, path.join(packageDir, 'SKILL.md'));
      for (let depth = 0; depth < 8; depth++) {
        packageDir = path.join(packageDir, `nested-${depth}`);
        await fs.mkdir(packageDir, { recursive: true });
        nestedPaths.push(packageDir);
      }
    }
    const run = async (_command: string, args: string[], options?: ProcessOptions) => {
      await installNamedFixture(options, args[5]);
      return success;
    };
    const lstatCounts = new Map<string, number>();
    const lstatOrder: string[] = [];
    let active = 0;
    let maxActive = 0;
    const originalLstat = fs.lstat.bind(fs);
    const originalReaddir = fs.readdir.bind(fs);
    const delay = () => new Promise<void>(resolve => setTimeout(resolve, 1));
    const lstatSpy = spyOn(fs, 'lstat').mockImplementation((async (
      target: string | Buffer | URL,
      options?: unknown
    ) => {
      const resolved = path.resolve(String(target));
      lstatCounts.set(resolved, (lstatCounts.get(resolved) ?? 0) + 1);
      lstatOrder.push(resolved);
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await delay();
        return await originalLstat(target, options as never);
      } finally {
        active--;
      }
    }) as unknown as typeof fs.lstat);
    const readdirSpy = spyOn(fs, 'readdir').mockImplementation((async (
      target: string | Buffer | URL,
      options?: unknown
    ) => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await delay();
        return await originalReaddir(target, options as never);
      } finally {
        active--;
      }
    }) as unknown as typeof fs.readdir);
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        run,
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 24 * 60 * 60 * 1_000,
      });
      await waitForRuntimeSkillsPnpmCacheMaintenance(cacheDir);
      expect(maxActive).toBeLessThanOrEqual(MAX_PNPM_CACHE_WALK_CONCURRENCY);
      expect(maxActive).toBeGreaterThan(1);
      const entryRootSet = new Set(entryRoots.map(entryRoot => path.resolve(entryRoot)));
      const firstChildIndex = lstatOrder.findIndex(target => !entryRootSet.has(target));
      expect(firstChildIndex).toBeGreaterThanOrEqual(0);
      const rootsBeforeFirstChild = lstatOrder
        .slice(0, firstChildIndex)
        .filter(target => entryRootSet.has(target)).length;
      expect(rootsBeforeFirstChild).toBeLessThanOrEqual(MAX_PNPM_CACHE_WALK_CONCURRENCY);
      for (const entryRoot of entryRoots) {
        expect(lstatCounts.get(path.resolve(entryRoot))).toBe(1);
      }
      for (const nestedPath of nestedPaths) {
        expect(lstatCounts.get(path.resolve(nestedPath))).toBe(1);
      }
    } finally {
      lstatSpy.mockRestore();
      readdirSpy.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('waits for active installs before invalidating the pnpm cache', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let invalidated = false;
    try {
      const installing = writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        run: async (_command, args, options) => {
          await fs.writeFile(path.join(cacheDir, 'active-marker'), 'active');
          started.resolve();
          await release.promise;
          expect(existsSync(path.join(cacheDir, 'active-marker'))).toBe(true);
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      await started.promise;
      const invalidation = invalidateRuntimeSkillsPnpmCache(cacheDir).then(() => {
        invalidated = true;
      });
      await new Promise<void>(resolve => setTimeout(resolve, 50));
      expect(invalidated).toBe(false);
      expect(existsSync(cacheDir)).toBe(true);
      release.resolve();
      await installing;
      await invalidation;
      expect(invalidated).toBe(true);
      expect(existsSync(cacheDir)).toBe(false);
    } finally {
      release.resolve();
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('serializes invalidation with installs started while the cache is being removed', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const rmStarted = Promise.withResolvers<void>();
    const releaseRm = Promise.withResolvers<void>();
    const installStarted = Promise.withResolvers<void>();
    let intercepted = false;
    const originalRm = fs.rm.bind(fs);
    const rmSpy = spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (!intercepted && path.resolve(String(target)) === path.resolve(cacheDir)) {
        intercepted = true;
        rmStarted.resolve();
        await releaseRm.promise;
      }
      return originalRm(target, options);
    });
    try {
      const invalidation = invalidateRuntimeSkillsPnpmCache(cacheDir);
      await rmStarted.promise;
      const installing = writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        run: async (_command, args, options) => {
          installStarted.resolve();
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      const startedWhileRemoving = await Promise.race([
        installStarted.promise.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 50)),
      ]);
      releaseRm.resolve();
      const results = await Promise.allSettled([invalidation, installing]);
      expect(startedWhileRemoving).toBe(false);
      expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(existsSync(cacheDir)).toBe(true);
      expect(await fs.readFile(path.join(home, '.kilocode/skills/first/SKILL.md'), 'utf8')).toBe(
        '# first'
      );
    } finally {
      releaseRm.resolve();
      rmSpy.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('aborts sibling remote installs when one fails without reporting a timeout', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const progress: string[] = [];
    const slowStarted = Promise.withResolvers<void>();
    let slowAborted = false;
    try {
      const rejection = await captureRejection(
        writeRuntimeSkills(
          home,
          [
            { name: 'bad', source: 'acme/bad' },
            { name: 'slow', source: 'acme/slow' },
          ],
          {
            pnpmCacheDir: path.join(home, 'pnpm-cache'),
            onProgress: detail => progress.push(detail),
            run: async (_command, args, options) => {
              if (args[5] === 'slow') {
                slowStarted.resolve();
                await new Promise<void>(resolve => {
                  if (options?.signal?.aborted) {
                    slowAborted = true;
                    resolve();
                    return;
                  }
                  options?.signal?.addEventListener(
                    'abort',
                    () => {
                      slowAborted = true;
                      resolve();
                    },
                    { once: true }
                  );
                });
                return {
                  exitCode: 124,
                  stdout: '',
                  stderr: '',
                  terminationReason: 'abort' as const,
                };
              }
              await slowStarted.promise;
              return { ...success, exitCode: 1 };
            },
          }
        )
      );
      expect(rejection).toMatchObject({
        message: expect.stringContaining('Failed to install skills.sh skill acme/bad@bad'),
      });
      expect(slowAborted).toBe(true);
      expect(progress.some(detail => detail.includes('timed out'))).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('executes duplicate skill names sequentially in declared order', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const sources: string[] = [];
    let active = 0;
    let maxActive = 0;
    try {
      await writeRuntimeSkills(
        home,
        [
          { name: 'find-skills', source: 'vercel-labs/skills' },
          { name: 'find-skills', source: 'acme/skills' },
        ],
        {
          pnpmCacheDir: path.join(home, 'pnpm-cache'),
          run: async (_command, args, options) => {
            sources.push(args[3]);
            active++;
            maxActive = Math.max(maxActive, active);
            try {
              await new Promise(resolve => setTimeout(resolve, 10));
              const installerHome = options?.env?.HOME;
              if (!installerHome) throw new Error('Missing isolated installation home');
              const directory = path.join(installerHome, '.agents/skills/find-skills');
              await fs.mkdir(directory, { recursive: true });
              await fs.writeFile(path.join(directory, 'SKILL.md'), `# ${args[3]}`);
              return success;
            } finally {
              active--;
            }
          },
        }
      );
      expect(maxActive).toBe(1);
      expect(sources).toEqual(['vercel-labs/skills', 'acme/skills']);
      expect(
        await fs.readFile(path.join(home, '.kilocode/skills/find-skills/SKILL.md'), 'utf8')
      ).toBe('# acme/skills');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('classifies a batch deadline before the first skill as a setup timeout', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const deadline = new AbortController();
    deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    try {
      expect(
        await captureRejection(
          writeRuntimeSkills(home, [{ name: 'find-skills', rawMarkdown: '# Find skills' }])
        )
      ).toMatchObject({ subtype: 'setup_command_timeout' });
      expect(existsSync(path.join(home, '.kilocode/skills/find-skills'))).toBe(false);
    } finally {
      timeout.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('classifies a batch deadline that expires between bundled skills', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const writeFile = spyOn(fs, 'writeFile').mockImplementation(async () => {
      deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    });
    try {
      expect(
        await captureRejection(
          writeRuntimeSkills(home, [
            { name: 'find-skills', rawMarkdown: '# Find skills' },
            { name: 'code-review', rawMarkdown: '# Code review' },
          ])
        )
      ).toMatchObject({ subtype: 'setup_command_timeout' });
      expect(writeFile).toHaveBeenCalledTimes(1);
    } finally {
      writeFile.mockRestore();
      timeout.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('classifies a batch deadline that expires after the final write', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const writeFile = spyOn(fs, 'writeFile').mockImplementation(async () => {
      deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    });
    try {
      expect(
        await captureRejection(
          writeRuntimeSkills(home, [{ name: 'find-skills', rawMarkdown: '# Find skills' }])
        )
      ).toMatchObject({ subtype: 'setup_command_timeout' });
    } finally {
      writeFile.mockRestore();
      timeout.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('preserves an external cancellation reason after the final write', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const controller = new AbortController();
    const writeFile = spyOn(fs, 'writeFile').mockImplementation(async () => {
      controller.abort(new Error('session stopped'));
    });
    try {
      expect(
        await captureRejection(
          writeRuntimeSkills(home, [{ name: 'find-skills', rawMarkdown: '# Find skills' }], {
            signal: controller.signal,
          })
        )
      ).toMatchObject({ message: 'session stopped' });
    } finally {
      writeFile.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('classifies a batch deadline with a specific failure and keeps the previous skills', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const deadline = new AbortController();
    const progress: string[] = [];
    try {
      await materializeRuntimeProfile(home, {
        runtimeSkills: [{ name: 'previous', rawMarkdown: 'Keep me' }],
      });
      const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
      try {
        expect(
          await captureRejection(
            materializeRuntimeProfile(
              home,
              {
                runtimeSkills: [{ name: 'find-skills', source: 'vercel-labs/skills' }],
              },
              {
                pnpmCacheDir: path.join(home, 'pnpm-cache'),
                onProgress: detail => progress.push(detail),
                run: async () => {
                  deadline.abort(new Error('batch timeout'));
                  return success;
                },
              }
            )
          )
        ).toMatchObject({ subtype: 'setup_command_timeout' });
      } finally {
        timeout.mockRestore();
      }
      expect(progress.at(-1)).toContain('installation timed out');
      expect(await fs.readFile(path.join(home, '.kilocode/skills/previous/SKILL.md'), 'utf8')).toBe(
        'Keep me'
      );
      expect((await fs.readdir(home)).some(name => name.startsWith('.profile-'))).toBe(false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('serializes shared-home preparation and allows recovery after an aborted install', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    try {
      await materializeRuntimeProfile(home, {
        runtimeSkills: [{ name: 'previous', rawMarkdown: 'Keep me' }],
      });
      const installing = materializeRuntimeProfile(
        home,
        {
          runtimeSkills: [{ name: 'find-skills', source: 'vercel-labs/skills' }],
        },
        {
          signal: controller.signal,
          pnpmCacheDir: path.join(home, 'pnpm-cache'),
          run: async () => {
            started.resolve();
            await finish.promise;
            return success;
          },
        }
      );
      const aborted = installing.catch((error: unknown) => error);
      await started.promise;
      const sibling = materializeRuntimeProfile(home, {
        runtimeSkills: [{ name: 'sibling', rawMarkdown: 'Next' }],
      });
      expect(await fs.readFile(path.join(home, '.kilocode/skills/previous/SKILL.md'), 'utf8')).toBe(
        'Keep me'
      );
      expect(existsSync(path.join(home, '.kilocode/skills/sibling'))).toBe(false);
      controller.abort(new Error('stopped'));
      finish.resolve();
      expect(await aborted).toMatchObject({ message: 'stopped' });
      await sibling;
      expect(await fs.readFile(path.join(home, '.kilocode/skills/sibling/SKILL.md'), 'utf8')).toBe(
        'Next'
      );
      expect((await fs.readdir(home)).some(name => name.startsWith('.profile-'))).toBe(false);
    } finally {
      finish.resolve();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('owns the default pnpm cache under the session home', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
    const expectedCache = path.join(path.resolve(home), '.cache', 'kilo', 'runtime-skills-pnpm');
    const seen: string[] = [];
    const run = async (_command: string, args: string[], options?: ProcessOptions) => {
      const env = options?.env;
      if (env?.XDG_CACHE_HOME === undefined) throw new Error('Missing pnpm cache root');
      seen.push(env.XDG_CACHE_HOME);
      await fs.writeFile(path.join(env.XDG_CACHE_HOME, 'marker'), 'cached');
      await installNamedFixture(options, args[5]);
      return success;
    };
    try {
      await materializeRuntimeProfile(
        home,
        { runtimeSkills: [{ name: 'first', source: 'acme/first' }] },
        { run }
      );
      await writeRuntimeSkills(home, [{ name: 'second', source: 'acme/second' }], { run });
      expect(seen).toEqual([expectedCache, expectedCache]);
      expect(await fs.readFile(path.join(expectedCache, 'marker'), 'utf8')).toBe('cached');
      expect(await fs.readFile(path.join(home, '.kilocode/skills/first/SKILL.md'), 'utf8')).toBe(
        '# first'
      );
      expect(await fs.readFile(path.join(home, '.kilocode/skills/second/SKILL.md'), 'utf8')).toBe(
        '# second'
      );
      await waitForRuntimeSkillsPnpmCacheMaintenance(expectedCache);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.env.RUN_SKILLS_SH_INSTALL_TEST !== '1')(
    'installs a public skills.sh skill using the real pinned CLI',
    async () => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-live-'));
      try {
        await materializeRuntimeProfile(
          home,
          {
            runtimeSkills: [{ name: 'find-skills', source: 'vercel-labs/skills' }],
          },
          { pnpmCacheDir: path.join(home, 'pnpm-cache') }
        );
        const manifest = await fs.readFile(
          path.join(home, '.kilocode/skills/find-skills/SKILL.md'),
          'utf8'
        );
        expect(manifest).toContain('find-skills');
        expect(manifest.length).toBeGreaterThan(100);
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    },
    150_000
  );

  it.skipIf(process.env.RUN_SKILLS_SH_INSTALL_TEST !== '1')(
    'installs multiple distinct public skills concurrently through one fresh pnpm cache',
    async () => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-live-'));
      const cacheDir = path.join(home, 'pnpm-cache');
      const skills = [
        { name: 'find-skills', source: 'vercel-labs/skills' },
        { name: 'durable-objects', source: 'cloudflare/skills' },
        { name: 'workers-best-practices', source: 'cloudflare/skills' },
        { name: 'wrangler', source: 'cloudflare/skills' },
      ];
      try {
        await materializeRuntimeProfile(
          home,
          { runtimeSkills: skills },
          { pnpmCacheDir: cacheDir }
        );
        for (const skill of skills) {
          const manifest = await fs.readFile(
            path.join(home, `.kilocode/skills/${skill.name}/SKILL.md`),
            'utf8'
          );
          expect(manifest.length).toBeGreaterThan(100);
        }
        expect(existsSync(cacheDir)).toBe(true);
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    },
    300_000
  );
});
