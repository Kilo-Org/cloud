import { describe, expect, it, spyOn } from 'bun:test';
import fsSync, { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { closePinnedDescriptor, loadLibc } from './control-plane/sandbox-files.js';
import { materializeRuntimeProfile } from './control-plane/runtime-profile.js';
import {
  RUNTIME_SKILLS_CACHE_WALK_CONCURRENCY,
  RUNTIME_SKILLS_CACHE_WALK_MAX_DEPTH,
  RUNTIME_SKILLS_CACHE_WALK_MAX_ENTRIES,
  invalidateRuntimeSkillsPnpmCache,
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

function directoryIdentity(target: string): { dev: number; ino: number } {
  const info = fsSync.statSync(target);
  return { dev: info.dev, ino: info.ino };
}

function descriptorDirectoryIdentity(target: string): { dev: number; ino: number } | null {
  const match = /^\/(?:proc\/self|dev)\/fd\/(\d+)$/.exec(target);
  if (match === null) return null;
  try {
    const info = fsSync.fstatSync(Number(match[1]));
    return info.isDirectory() ? { dev: info.dev, ino: info.ino } : null;
  } catch {
    return null;
  }
}

function descriptorMatchesDirectory(
  target: string,
  expected: { dev: number; ino: number }
): boolean {
  const identity = descriptorDirectoryIdentity(target);
  return identity !== null && identity.dev === expected.dev && identity.ino === expected.ino;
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
      await waitForCondition(() => !existsSync(expired));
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
    const previousNetwork = {
      REQUESTS_CA_BUNDLE: process.env.REQUESTS_CA_BUNDLE,
      SSL_CERT_DIR: process.env.SSL_CERT_DIR,
      NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
    };
    process.env.NODE_EXTRA_CA_CERTS = '/test/intercept-ca.pem';
    process.env.REQUESTS_CA_BUNDLE = '/test/intercept-ca.pem';
    process.env.SSL_CERT_DIR = '/test/certs';
    process.env.NODE_USE_ENV_PROXY = '1';
    process.env.KILOCODE_TOKEN = 'must-not-reach-installer';
    try {
      await writeRuntimeSkills(home, [{ name: 'find-skills', source: 'vercel-labs/skills' }], {
        pnpmCacheDir: path.join(home, 'pnpm-cache'),
        run: async (_command, _args, options) => {
          expect(options?.env?.NODE_EXTRA_CA_CERTS).toBe('/test/intercept-ca.pem');
          expect(options?.env?.REQUESTS_CA_BUNDLE).toBe('/test/intercept-ca.pem');
          expect(options?.env?.SSL_CERT_DIR).toBe('/test/certs');
          expect(options?.env?.NODE_USE_ENV_PROXY).toBe('1');
          expect(options?.env?.KILOCODE_TOKEN).toBeUndefined();
          await installFixture(options);
          return success;
        },
      });
    } finally {
      if (previousCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
      else process.env.NODE_EXTRA_CA_CERTS = previousCa;
      for (const [key, value] of Object.entries(previousNetwork)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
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
      await waitForCondition(() => !existsSync(expired));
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
      await waitForCondition(() => !existsSync(older));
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
      await fs.mkdir(path.dirname(staleManifest), { recursive: true });
      await fs.mkdir(path.dirname(freshManifest), { recursive: true });
      await fs.writeFile(staleManifest, 'stale');
      await fs.writeFile(stalePackage, 'stale-sibling');
      await fs.writeFile(freshManifest, 'fresh');
      const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1_000);
      await fs.utimes(staleManifest, twoDaysAgo, twoDaysAgo);
      await fs.utimes(stalePackage, twoDaysAgo, twoDaysAgo);
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        run,
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 24 * 60 * 60 * 1_000,
      });
      await waitForCondition(() => !existsSync(staleEntry));
      expect(existsSync(staleEntry)).toBe(false);
      expect(existsSync(freshEntry)).toBe(true);
      expect(await fs.readFile(freshManifest, 'utf8')).toBe('fresh');
    } finally {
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

  it('returns successful installs while cache maintenance is gated', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-gated-prune-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const expired = path.join(cacheDir, 'expired.bin');
    await fs.writeFile(expired, 'old');
    const past = new Date(Date.now() - 60 * 60 * 1_000);
    await fs.utimes(expired, past, past);
    const maintenanceStarted = Promise.withResolvers<void>();
    const releaseMaintenance = Promise.withResolvers<void>();
    const cacheIdentity = directoryIdentity(cacheDir);
    let gated = false;
    const originalOpendir = fs.opendir.bind(fs);
    const opendirSpy = spyOn(fs, 'opendir').mockImplementation(((
      ...args: unknown[]
    ): Promise<unknown> => {
      const target = typeof args[0] === 'string' ? args[0] : undefined;
      if (!gated && target !== undefined && descriptorMatchesDirectory(target, cacheIdentity)) {
        gated = true;
        maintenanceStarted.resolve();
        return releaseMaintenance.promise.then(
          () => Reflect.apply(originalOpendir, fs, args) as Promise<unknown>
        );
      }
      return Reflect.apply(originalOpendir, fs, args) as Promise<unknown>;
    }) as unknown as typeof fs.opendir);
    try {
      const installing = writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60_000,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      await maintenanceStarted.promise;
      const outcome = await Promise.race([
        installing.then(() => 'installed'),
        new Promise<'pending'>(resolve => setTimeout(() => resolve('pending'), 1_000)),
      ]);
      expect(outcome).toBe('installed');
      expect(existsSync(expired)).toBe(true);
      releaseMaintenance.resolve();
      await waitForCondition(() => !existsSync(expired));
      expect(existsSync(expired)).toBe(false);
    } finally {
      releaseMaintenance.resolve();
      opendirSpy.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('serializes subsequent installs and invalidation behind maintenance and aborts waiters', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-serialized-prune-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const maintenanceStarted = Promise.withResolvers<void>();
    const releaseMaintenance = Promise.withResolvers<void>();
    let gated = false;
    let secondInstalls = 0;
    let thirdInstalls = 0;
    let invalidated = false;
    const cacheIdentity = directoryIdentity(cacheDir);
    const originalOpendir = fs.opendir.bind(fs);
    const opendirSpy = spyOn(fs, 'opendir').mockImplementation(((
      ...args: unknown[]
    ): Promise<unknown> => {
      const target = typeof args[0] === 'string' ? args[0] : undefined;
      if (!gated && target !== undefined && descriptorMatchesDirectory(target, cacheIdentity)) {
        gated = true;
        maintenanceStarted.resolve();
        return releaseMaintenance.promise.then(
          () => Reflect.apply(originalOpendir, fs, args) as Promise<unknown>
        );
      }
      return Reflect.apply(originalOpendir, fs, args) as Promise<unknown>;
    }) as unknown as typeof fs.opendir);
    const controller = new AbortController();
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      await maintenanceStarted.promise;
      const second = writeRuntimeSkills(home, [{ name: 'second', source: 'acme/second' }], {
        pnpmCacheDir: cacheDir,
        run: async (_command, args, options) => {
          secondInstalls++;
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      const invalidation = invalidateRuntimeSkillsPnpmCache(cacheDir).then(() => {
        invalidated = true;
      });
      const aborted = writeRuntimeSkills(home, [{ name: 'third', source: 'acme/third' }], {
        signal: controller.signal,
        pnpmCacheDir: cacheDir,
        run: async (_command, args, options) => {
          thirdInstalls++;
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      controller.abort(new Error('stop waiting for maintenance'));
      expect(await captureRejection(aborted)).toMatchObject({
        message: 'stop waiting for maintenance',
      });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(secondInstalls).toBe(0);
      expect(thirdInstalls).toBe(0);
      expect(invalidated).toBe(false);
      releaseMaintenance.resolve();
      await second;
      await invalidation;
      expect(secondInstalls).toBe(1);
      expect(thirdInstalls).toBe(0);
      expect(invalidated).toBe(true);
      expect(existsSync(cacheDir)).toBe(false);
    } finally {
      releaseMaintenance.resolve();
      opendirSpy.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('duplicates a pinned cache descriptor before returning and cleans it up after pruning', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-pinned-cache-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const expired = path.join(cacheDir, 'expired.bin');
    await fs.writeFile(expired, 'old');
    const past = new Date(Date.now() - 60 * 60 * 1_000);
    await fs.utimes(expired, past, past);
    const cacheFd = fsSync.openSync(
      cacheDir,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    let cacheFdClosed = false;
    const maintenanceStarted = Promise.withResolvers<void>();
    const releaseMaintenance = Promise.withResolvers<void>();
    const cacheIdentity = directoryIdentity(cacheDir);
    let gated = false;
    const originalOpendir = fs.opendir.bind(fs);
    const opendirSpy = spyOn(fs, 'opendir').mockImplementation(((
      ...args: unknown[]
    ): Promise<unknown> => {
      const target = typeof args[0] === 'string' ? args[0] : undefined;
      if (!gated && target !== undefined && descriptorMatchesDirectory(target, cacheIdentity)) {
        gated = true;
        maintenanceStarted.resolve();
        return releaseMaintenance.promise.then(
          () => Reflect.apply(originalOpendir, fs, args) as Promise<unknown>
        );
      }
      return Reflect.apply(originalOpendir, fs, args) as Promise<unknown>;
    }) as unknown as typeof fs.opendir);
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheFd: cacheFd,
        pnpmCacheTtlMs: 60_000,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      await maintenanceStarted.promise;
      closePinnedDescriptor(cacheFd);
      cacheFdClosed = true;
      releaseMaintenance.resolve();
      await waitForCondition(() => !existsSync(expired));
      expect(existsSync(expired)).toBe(false);
    } finally {
      releaseMaintenance.resolve();
      opendirSpy.mockRestore();
      if (!cacheFdClosed) closePinnedDescriptor(cacheFd);
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('preserves nested, empty-directory, and symlink cache expiration boundaries', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-layout-'));
    const home = path.join(root, 'home');
    const cacheDir = path.join(root, 'cache');
    const outside = path.join(root, 'outside');
    await fs.mkdir(home);
    await fs.mkdir(path.join(cacheDir, 'nested-old'), { recursive: true });
    await fs.mkdir(path.join(cacheDir, 'nested-fresh'), { recursive: true });
    await fs.mkdir(path.join(cacheDir, 'empty-expired'), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    const oldFile = path.join(cacheDir, 'nested-old', 'old.bin');
    const freshFile = path.join(cacheDir, 'nested-fresh', 'fresh.bin');
    const outsideFile = path.join(outside, 'keep.bin');
    const namedLink = path.join(cacheDir, 'link-expired');
    await fs.writeFile(oldFile, 'old');
    await fs.writeFile(freshFile, 'fresh');
    await fs.writeFile(outsideFile, 'keep');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await fs.utimes(oldFile, old, old);
    await fs.utimes(path.join(cacheDir, 'nested-old'), old, old);
    await fs.utimes(path.join(cacheDir, 'nested-fresh'), old, old);
    await fs.utimes(path.join(cacheDir, 'empty-expired'), old, old);
    await fs.symlink(outside, namedLink);
    await fs.lutimes(namedLink, old, old);
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      await waitForCondition(
        () =>
          !existsSync(path.join(cacheDir, 'nested-old')) &&
          !existsSync(path.join(cacheDir, 'empty-expired')) &&
          !existsSync(namedLink)
      );
      expect(existsSync(path.join(cacheDir, 'nested-old'))).toBe(false);
      expect(existsSync(path.join(cacheDir, 'empty-expired'))).toBe(false);
      expect(existsSync(namedLink)).toBe(false);
      expect(existsSync(path.join(cacheDir, 'nested-fresh'))).toBe(true);
      expect(await fs.readFile(freshFile, 'utf8')).toBe('fresh');
      expect(await fs.readFile(outsideFile, 'utf8')).toBe('keep');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('tolerates metadata failures while pruning remaining cache entries', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-meta-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const skipMe = path.join(cacheDir, 'skip-me.bin');
    const unreadable = path.join(cacheDir, 'unreadable');
    const expired = path.join(cacheDir, 'expired.bin');
    await fs.writeFile(skipMe, 'skip');
    await fs.mkdir(unreadable);
    await fs.writeFile(path.join(unreadable, 'fresh.bin'), 'fresh');
    await fs.writeFile(expired, 'old');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await fs.utimes(skipMe, old, old);
    await fs.utimes(expired, old, old);
    await fs.utimes(unreadable, old, old);
    const libc = requireLibc();
    const fstatat = libc.fstatat;
    if (fstatat === undefined) throw new Error('fstatat unavailable');
    const originalFstatat = fstatat.bind(libc);
    const fstatatSpy = spyOn(
      libc as { fstatat: NonNullable<typeof libc.fstatat> },
      'fstatat'
    ).mockImplementation((dirFd, name, buffer, flags) => {
      if (cName(name) === 'skip-me.bin') {
        originalFstatat(dirFd, Buffer.from('missing-entry\0'), buffer, flags);
        return -1;
      }
      return originalFstatat(dirFd, name, buffer, flags);
    });
    const unreadableIdentity = directoryIdentity(unreadable);
    const originalOpendir = fs.opendir.bind(fs);
    const opendirSpy = spyOn(fs, 'opendir').mockImplementation(((
      ...args: unknown[]
    ): Promise<unknown> => {
      const target = typeof args[0] === 'string' ? args[0] : undefined;
      if (target !== undefined && descriptorMatchesDirectory(target, unreadableIdentity)) {
        return Promise.reject(Object.assign(new Error('unreadable'), { code: 'EACCES' }));
      }
      return Reflect.apply(originalOpendir, fs, args) as Promise<unknown>;
    }) as unknown as typeof fs.opendir);
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      await waitForCondition(() => !existsSync(expired) && !existsSync(unreadable));
      expect(existsSync(expired)).toBe(false);
      expect(existsSync(unreadable)).toBe(false);
      expect(existsSync(skipMe)).toBe(true);
    } finally {
      fstatatSpy.mockRestore();
      opendirSpy.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('skips cache pruning when metadata inspection fails with a resource error', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-resource-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const expired = path.join(cacheDir, 'expired.bin');
    const fresh = path.join(cacheDir, 'fresh.bin');
    await fs.writeFile(expired, 'old');
    await fs.writeFile(fresh, 'fresh');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await fs.utimes(expired, old, old);
    const libc = requireLibc();
    const fstatat = libc.fstatat;
    if (fstatat === undefined) throw new Error('fstatat unavailable');
    const originalFstatat = fstatat.bind(libc);
    const originalErrno = libc.errno.bind(libc);
    let forcedErrno: number | undefined;
    const errnoSpy = spyOn(libc, 'errno').mockImplementation(() => {
      if (forcedErrno !== undefined) {
        const value = forcedErrno;
        forcedErrno = undefined;
        return value;
      }
      return originalErrno();
    });
    const fstatatSpy = spyOn(
      libc as { fstatat: NonNullable<typeof libc.fstatat> },
      'fstatat'
    ).mockImplementation((dirFd, name, buffer, flags) => {
      if (cName(name) === 'fresh.bin') {
        forcedErrno = 24;
        return -1;
      }
      return originalFstatat(dirFd, name, buffer, flags);
    });
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      let expiredPresentInNextRun = false;
      await writeRuntimeSkills(home, [{ name: 'second', source: 'acme/second' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run: async (_command, args, options) => {
          expiredPresentInNextRun = existsSync(expired);
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      expect(expiredPresentInNextRun).toBe(true);
      expect(existsSync(expired)).toBe(true);
      expect(existsSync(fresh)).toBe(true);
    } finally {
      fstatatSpy.mockRestore();
      errnoSpy.mockRestore();
      await invalidateRuntimeSkillsPnpmCache(cacheDir);
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('bounds cache walk concurrency and stats each measured entry once', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-work-'));
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-cache-'));
    const fixturePaths: string[] = [];
    for (let entryIndex = 0; entryIndex < 16; entryIndex++) {
      const packageDir = path.join(
        cacheDir,
        'pnpm-cache',
        'dlx',
        `hash-${entryIndex}`,
        'node_modules',
        'pkg',
        'lib'
      );
      await fs.mkdir(packageDir, { recursive: true });
      for (let fileIndex = 0; fileIndex < 4; fileIndex++) {
        const file = path.join(packageDir, `file-${fileIndex}.js`);
        await fs.writeFile(file, 'module.exports = 1;');
        fixturePaths.push(file);
      }
    }
    const expired = path.join(cacheDir, 'expired.bin');
    await fs.writeFile(expired, 'old');
    const past = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await fs.utimes(expired, past, past);
    const libc = requireLibc();
    const fstatat = libc.fstatat;
    if (fstatat === undefined) throw new Error('fstatat unavailable');
    const originalFstatat = fstatat.bind(libc);
    const originalOpendir = fs.opendir.bind(fs);
    const opendirCalls = new Map<string, number>();
    const fstatatCalls = new Map<string, number>();
    let inFlight = 0;
    let maxInFlight = 0;
    const opendirSpy = spyOn(fs, 'opendir').mockImplementation(((
      ...args: unknown[]
    ): Promise<unknown> => {
      const target = typeof args[0] === 'string' ? args[0] : undefined;
      const identity = target !== undefined ? descriptorDirectoryIdentity(target) : null;
      if (identity !== null) {
        const key = `${identity.dev}:${identity.ino}`;
        opendirCalls.set(key, (opendirCalls.get(key) ?? 0) + 1);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
      }
      return (Reflect.apply(originalOpendir, fs, args) as Promise<unknown>).finally(() => {
        if (identity !== null) inFlight--;
      });
    }) as unknown as typeof fs.opendir);
    const fstatatSpy = spyOn(
      libc as { fstatat: NonNullable<typeof libc.fstatat> },
      'fstatat'
    ).mockImplementation((dirFd, name, buffer, flags) => {
      const parent = fsSync.fstatSync(dirFd);
      const key = `${parent.dev}:${parent.ino}/${cName(name)}`;
      fstatatCalls.set(key, (fstatatCalls.get(key) ?? 0) + 1);
      return originalFstatat(dirFd, name, buffer, flags);
    });
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      await waitForCondition(() => !existsSync(expired));
      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(RUNTIME_SKILLS_CACHE_WALK_CONCURRENCY);
      for (const count of opendirCalls.values()) expect(count).toBe(1);
      for (const count of fstatatCalls.values()) expect(count).toBe(1);
      for (const fixturePath of fixturePaths) {
        const parent = fsSync.statSync(path.dirname(fixturePath));
        const key = `${parent.dev}:${parent.ino}/${path.basename(fixturePath)}`;
        expect(fstatatCalls.get(key)).toBe(1);
      }
    } finally {
      fstatatSpy.mockRestore();
      opendirSpy.mockRestore();
      await invalidateRuntimeSkillsPnpmCache(cacheDir);
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('refuses to prune a cache root replaced by a symlink before release', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-root-symlink-'));
    const home = path.join(root, 'home');
    const cacheDir = path.join(root, 'cache');
    const moved = path.join(root, 'moved-cache');
    const outside = path.join(root, 'outside');
    await fs.mkdir(home);
    await fs.mkdir(cacheDir);
    await fs.mkdir(outside);
    const outsideOld = path.join(outside, 'outside-old.bin');
    await fs.writeFile(outsideOld, 'old');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await fs.utimes(outsideOld, old, old);
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          await fs.rename(cacheDir, moved);
          await fs.symlink(outside, cacheDir);
          return success;
        },
      });
      await waitForCondition(() => !existsSync(outsideOld), 500);
      expect(existsSync(outsideOld)).toBe(true);
      expect(await fs.readFile(outsideOld, 'utf8')).toBe('old');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a symlinked cache root when validating a pinned cache descriptor', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-pinned-symlink-'));
    const home = path.join(root, 'home');
    const cacheDir = path.join(root, 'cache');
    const moved = path.join(root, 'moved-cache');
    await fs.mkdir(home);
    await fs.mkdir(cacheDir);
    const expired = path.join(cacheDir, 'expired.bin');
    await fs.writeFile(expired, 'old');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await fs.utimes(expired, old, old);
    const cacheFd = fsSync.openSync(
      cacheDir,
      fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY
    );
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheFd: cacheFd,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          await fs.rename(cacheDir, moved);
          await fs.symlink(moved, cacheDir);
          return success;
        },
      });
      const movedExpired = path.join(moved, 'expired.bin');
      await waitForCondition(() => !existsSync(movedExpired), 500);
      expect(existsSync(movedExpired)).toBe(true);
    } finally {
      closePinnedDescriptor(cacheFd);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps walking a pinned cache root when it is replaced during maintenance', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-root-swap-'));
    const home = path.join(root, 'home');
    const cacheDir = path.join(root, 'cache');
    const moved = path.join(root, 'moved-cache');
    const outside = path.join(root, 'outside');
    await fs.mkdir(home);
    await fs.mkdir(cacheDir);
    await fs.mkdir(outside);
    const expired = path.join(cacheDir, 'expired.bin');
    const outsideOld = path.join(outside, 'outside-old.bin');
    await fs.writeFile(expired, 'old');
    await fs.writeFile(outsideOld, 'outside');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await fs.utimes(expired, old, old);
    await fs.utimes(outsideOld, old, old);
    const maintenanceStarted = Promise.withResolvers<void>();
    const releaseMaintenance = Promise.withResolvers<void>();
    const cacheIdentity = directoryIdentity(cacheDir);
    let gated = false;
    const originalOpendir = fs.opendir.bind(fs);
    const opendirSpy = spyOn(fs, 'opendir').mockImplementation(((
      ...args: unknown[]
    ): Promise<unknown> => {
      const target = typeof args[0] === 'string' ? args[0] : undefined;
      if (!gated && target !== undefined && descriptorMatchesDirectory(target, cacheIdentity)) {
        gated = true;
        maintenanceStarted.resolve();
        return releaseMaintenance.promise.then(
          () => Reflect.apply(originalOpendir, fs, args) as Promise<unknown>
        );
      }
      return Reflect.apply(originalOpendir, fs, args) as Promise<unknown>;
    }) as unknown as typeof fs.opendir);
    try {
      const installing = writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      await maintenanceStarted.promise;
      await fs.rename(cacheDir, moved);
      await fs.symlink(outside, cacheDir);
      releaseMaintenance.resolve();
      await installing;
      const movedExpired = path.join(moved, 'expired.bin');
      await waitForCondition(() => !existsSync(movedExpired) || !existsSync(outsideOld), 2_000);
      expect(existsSync(outsideOld)).toBe(true);
      expect(existsSync(movedExpired)).toBe(false);
    } finally {
      releaseMaintenance.resolve();
      opendirSpy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not traverse a symlinked dlx container while pruning', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-dlx-link-'));
    const home = path.join(root, 'home');
    const cacheDir = path.join(root, 'cache');
    const outside = path.join(root, 'outside');
    const outsideEntry = path.join(outside, 'stale-hash');
    await fs.mkdir(home);
    await fs.mkdir(path.join(cacheDir, 'pnpm-cache'), { recursive: true });
    await fs.mkdir(outsideEntry, { recursive: true });
    const outsideFile = path.join(outsideEntry, 'stale.bin');
    await fs.writeFile(outsideFile, 'old');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await fs.utimes(outsideFile, old, old);
    await fs.utimes(outsideEntry, old, old);
    await fs.symlink(outside, path.join(cacheDir, 'pnpm-cache', 'dlx'));
    const expired = path.join(cacheDir, 'expired.bin');
    await fs.writeFile(expired, 'old');
    await fs.utimes(expired, old, old);
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      await waitForCondition(() => !existsSync(expired));
      expect(existsSync(expired)).toBe(false);
      expect(existsSync(outsideFile)).toBe(true);
      expect(await fs.readFile(outsideFile, 'utf8')).toBe('old');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips eviction when the cache walk exceeds the depth bound', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-depth-bound-'));
    const home = path.join(root, 'home');
    const cacheDir = path.join(root, 'cache');
    await fs.mkdir(home);
    await fs.mkdir(cacheDir);
    let deep = path.join(cacheDir, 'deep');
    await fs.mkdir(deep);
    for (let index = 0; index < RUNTIME_SKILLS_CACHE_WALK_MAX_DEPTH + 2; index++) {
      deep = path.join(deep, `d${index}`);
      await fs.mkdir(deep);
    }
    const expired = path.join(cacheDir, 'expired.bin');
    await fs.writeFile(expired, 'old');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await fs.utimes(expired, old, old);
    const run = async (_command: string, args: string[], options?: ProcessOptions) => {
      await installNamedFixture(options, args[5]);
      return success;
    };
    const pinnedRootFds = new Set<number>();
    let maintenanceSettled = false;
    const originalOpenSync = fsSync.openSync.bind(fsSync);
    const originalCloseSync = fsSync.closeSync.bind(fsSync);
    const openSpy = spyOn(fsSync, 'openSync').mockImplementation(((...args: unknown[]): number => {
      const fd = Reflect.apply(originalOpenSync, fsSync, args) as number;
      const target = typeof args[0] === 'string' ? args[0] : undefined;
      const flags = typeof args[1] === 'number' ? args[1] : 0;
      if (
        target !== undefined &&
        path.resolve(target) === path.resolve(cacheDir) &&
        (flags & fsSync.constants.O_DIRECTORY) !== 0
      ) {
        pinnedRootFds.add(fd);
      }
      return fd;
    }) as unknown as typeof fsSync.openSync);
    const closeSpy = spyOn(fsSync, 'closeSync').mockImplementation(((fd: number): void => {
      originalCloseSync(fd);
      if (pinnedRootFds.delete(fd)) maintenanceSettled = true;
    }) as unknown as typeof fsSync.closeSync);
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run,
      });
      await waitForCondition(() => maintenanceSettled);
      expect(maintenanceSettled).toBe(true);
      expect(existsSync(expired)).toBe(true);
    } finally {
      closeSpy.mockRestore();
      openSpy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips eviction when the cache walk exceeds the entry bound', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-entry-bound-'));
    const home = path.join(root, 'home');
    const cacheDir = path.join(root, 'cache');
    await fs.mkdir(home);
    await fs.mkdir(cacheDir);
    const expired = path.join(cacheDir, 'expired.bin');
    await fs.writeFile(expired, 'old');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await fs.utimes(expired, old, old);
    const cacheIdentity = directoryIdentity(cacheDir);
    let readCount = 0;
    const fakeDirectory = {
      read: async () => {
        readCount++;
        if (readCount <= RUNTIME_SKILLS_CACHE_WALK_MAX_ENTRIES) return { name: '' };
        if (readCount === RUNTIME_SKILLS_CACHE_WALK_MAX_ENTRIES + 1) {
          return { name: 'expired.bin' };
        }
        return null;
      },
      close: async () => undefined,
    };
    const originalOpendir = fs.opendir.bind(fs);
    const opendirSpy = spyOn(fs, 'opendir').mockImplementation(((
      ...args: unknown[]
    ): Promise<unknown> => {
      const target = typeof args[0] === 'string' ? args[0] : undefined;
      if (target !== undefined && descriptorMatchesDirectory(target, cacheIdentity)) {
        return Promise.resolve(fakeDirectory);
      }
      return Reflect.apply(originalOpendir, fs, args) as Promise<unknown>;
    }) as unknown as typeof fs.opendir);
    const pinnedRootFds = new Set<number>();
    let maintenanceSettled = false;
    const originalOpenSync = fsSync.openSync.bind(fsSync);
    const originalCloseSync = fsSync.closeSync.bind(fsSync);
    const openSpy = spyOn(fsSync, 'openSync').mockImplementation(((...args: unknown[]): number => {
      const fd = Reflect.apply(originalOpenSync, fsSync, args) as number;
      const target = typeof args[0] === 'string' ? args[0] : undefined;
      const flags = typeof args[1] === 'number' ? args[1] : 0;
      if (
        target !== undefined &&
        path.resolve(target) === path.resolve(cacheDir) &&
        (flags & fsSync.constants.O_DIRECTORY) !== 0
      ) {
        pinnedRootFds.add(fd);
      }
      return fd;
    }) as unknown as typeof fsSync.openSync);
    const closeSpy = spyOn(fsSync, 'closeSync').mockImplementation(((fd: number): void => {
      originalCloseSync(fd);
      if (pinnedRootFds.delete(fd)) maintenanceSettled = true;
    }) as unknown as typeof fsSync.closeSync);
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      await waitForCondition(() => maintenanceSettled);
      expect(maintenanceSettled).toBe(true);
      expect(readCount).toBe(RUNTIME_SKILLS_CACHE_WALK_MAX_ENTRIES + 1);
      expect(existsSync(expired)).toBe(true);
    } finally {
      closeSpy.mockRestore();
      openSpy.mockRestore();
      opendirSpy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps open directory descriptors bounded while walking a wide cache tree', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-wide-walk-'));
    const home = path.join(root, 'home');
    const cacheDir = path.join(root, 'cache');
    await fs.mkdir(home);
    const wide = path.join(cacheDir, 'pnpm-cache', 'dlx', 'hash-wide');
    await fs.mkdir(wide, { recursive: true });
    const width = 300;
    for (let index = 0; index < width; index++) {
      await fs.mkdir(path.join(wide, `branch-${index}`, 'leaf'), { recursive: true });
    }
    const expired = path.join(cacheDir, 'expired.bin');
    await fs.writeFile(expired, 'old');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await fs.utimes(expired, old, old);
    const libc = requireLibc();
    const originalOpenat = libc.openat.bind(libc);
    const openDirectoryFds = new Set<number>();
    let maxOpenDirectories = 0;
    const openatSpy = spyOn(libc, 'openat').mockImplementation((dirfd, name, flags, mode) => {
      const fd = originalOpenat(dirfd, name, flags, mode);
      if (fd >= 0 && (flags & fsSync.constants.O_DIRECTORY) !== 0) {
        openDirectoryFds.add(fd);
        maxOpenDirectories = Math.max(maxOpenDirectories, openDirectoryFds.size);
      }
      return fd;
    });
    const originalCloseSync = fsSync.closeSync.bind(fsSync);
    const closeSpy = spyOn(fsSync, 'closeSync').mockImplementation((fd: number) => {
      openDirectoryFds.delete(fd);
      return originalCloseSync(fd);
    });
    try {
      await writeRuntimeSkills(home, [{ name: 'first', source: 'acme/first' }], {
        pnpmCacheDir: cacheDir,
        pnpmCacheTtlMs: 60 * 60 * 1_000,
        run: async (_command, args, options) => {
          await installNamedFixture(options, args[5]);
          return success;
        },
      });
      await waitForCondition(() => !existsSync(expired) && openDirectoryFds.size === 0);
      expect(existsSync(expired)).toBe(false);
      expect(openDirectoryFds.size).toBe(0);
      expect(maxOpenDirectories).toBeGreaterThan(1);
      expect(maxOpenDirectories).toBeLessThanOrEqual(RUNTIME_SKILLS_CACHE_WALK_CONCURRENCY * 4);
    } finally {
      closeSpy.mockRestore();
      openatSpy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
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
