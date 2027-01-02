import {
  environmentBuildInputSchema,
  environmentBuildEventsSchema,
} from '../../../src/shared/environment-build-protocol.js';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  REPOSITORY_SELECTION_GIT_ENV_VARS,
  SYSTEM_GIT_CONFIG_ENV,
} from '../../../src/shared/runtime-environment.js';
import { CONTROL_PLANE_SETUP_EVENTS } from '../../../src/shared/control-plane-protocol.js';
import type {
  EnvironmentBuildEvents,
  EnvironmentBuildGit,
  EnvironmentBuildInput,
} from '../../../src/shared/environment-build-protocol.js';
import {
  LOCAL_GIT_TIMEOUT_MS,
  createRepositoryPreparation,
} from '../control-plane/repository-preparation.js';
import { directoryHome } from '../control-plane/workspace-home.js';
import { readWorkspaceStamp, writeWorkspaceStamp } from '../control-plane/workspace-stamp.js';
import { gitCredentialRecordPath } from '../control/git-credentials.js';
import { git, runProcess, type GitOptions } from '../utils.js';
import { removeBuildCredentials, stopOtherProcesses, type CleanupInput } from './cleanup.js';
import { createBuildReporter } from './reporter.js';
import {
  ENVIRONMENT_BUILD_CONCURRENCY,
  builderSetupEnvironment,
  runEnvironmentBuild,
  setupEventLine,
} from './run.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

let root: string;
let origin: string;
let directory: string;
let homeRoot: string;
let tip: string;

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'environment-builder-'));
  origin = path.join(root, 'origin.git');
  const author = path.join(root, 'author');
  directory = path.join(root, 'workspace', 'app');
  homeRoot = path.join(root, 'home');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env: GIT_ENV });
  execFileSync('git', ['clone', '-q', origin, author], { env: GIT_ENV, stdio: 'ignore' });
  await fs.writeFile(path.join(author, 'README'), 'one');
  gitIn(author, 'add', 'README');
  gitIn(author, 'commit', '-q', '-m', 'first');
  gitIn(author, 'push', '-q', 'origin', 'HEAD:main');
  tip = gitIn(author, 'rev-parse', 'HEAD');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

type SingleBuildInput = Extract<EnvironmentBuildInput, { git: EnvironmentBuildGit }>;

function buildInput(overrides: Partial<SingleBuildInput> = {}): SingleBuildInput {
  return {
    environmentId: '11111111-1111-4111-8111-111111111111',
    buildId: '22222222-2222-4222-8222-222222222222',
    allocationId: '33333333-3333-4333-8333-333333333333',
    git: { url: pathToFileURL(origin).toString() },
    directory: '/workspace/app',
    commands: [],
    env: { PLAIN: 'plain-value', API_TOKEN: 'secret-canary-value' },
    secretKeys: ['API_TOKEN'],
    deadlineAt: Date.now() + 60_000,
    ...overrides,
  };
}

/** The protocol fixes every path under `/workspace`; tests run the same layout under a temp root. */
function underTempRoot(input: EnvironmentBuildInput): EnvironmentBuildInput {
  const move = (value: string): string => path.join(root, value);
  const moved = { ...input, directory: move(input.directory) };
  return (
    input.members === undefined
      ? moved
      : {
          ...moved,
          members: input.members.map(member => ({ ...member, directory: move(member.directory) })),
        }
  ) as EnvironmentBuildInput;
}

/** Two repositories with one commit each; the first is `origin`. */
async function secondOrigin(): Promise<{ url: string; tip: string }> {
  const bare = path.join(root, 'origin-two.git');
  const author = path.join(root, 'author-two');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { env: GIT_ENV });
  execFileSync('git', ['clone', '-q', bare, author], { env: GIT_ENV, stdio: 'ignore' });
  await fs.writeFile(path.join(author, 'README'), 'two');
  gitIn(author, 'add', 'README');
  gitIn(author, 'commit', '-q', '-m', 'first');
  gitIn(author, 'push', '-q', 'origin', 'HEAD:main');
  return { url: pathToFileURL(bare).toString(), tip: gitIn(author, 'rev-parse', 'HEAD') };
}

function v2Input(
  directory: string,
  members: Array<{ url: string; directory: string; repoFullName: string; token?: string }>,
  commands: string[] = []
): EnvironmentBuildInput {
  return environmentBuildInputSchema.parse({
    environmentId: '11111111-1111-4111-8111-111111111111',
    buildId: '22222222-2222-4222-8222-222222222222',
    allocationId: '33333333-3333-4333-8333-333333333333',
    members,
    directory,
    commands,
    env: {},
    secretKeys: [],
    deadlineAt: Date.now() + 60_000,
  });
}

function harness(
  options: {
    cleanup?: typeof removeBuildCredentials;
    retireScm?: () => Promise<void>;
    onClone?: (home: string) => Promise<void>;
    runGit?: typeof git;
    /** Real HTTPS remote URL to the local repository that stands in for it. */
    remotes?: Record<string, string>;
    /** Progress details emitted for each target before it clones. */
    cloneProgress?: readonly string[];
    /** Wrapper process environment inherited by the build. */
    inherited?: NodeJS.ProcessEnv;
  } = {}
) {
  const lines: string[] = [];
  const steps: string[] = [];
  let stopped = 0;
  const repository = createRepositoryPreparation({
    runGit: (args, opts) => (options.runGit ?? git)(args, opts),
    runSetup: (command, dir, env, onOutput, signal) =>
      runProcess('sh', ['-c', command], {
        cwd: dir,
        env,
        inheritEnv: false,
        ...(signal ? { signal } : {}),
        ...(onOutput ? { onOutput } : {}),
      }),
    sleep: async () => undefined,
    mkdir: dir => fs.mkdir(dir, { recursive: true }).then(() => undefined),
    hasGit: dir =>
      fs.access(path.join(dir, '.git', 'HEAD')).then(
        () => true,
        () => false
      ),
    log: () => undefined,
    allowFileProtocolForTest: true,
  });
  const cloneRepository: typeof repository.cloneRepository = options.remotes
    ? cloneInput => {
        const remote = cloneInput.git;
        return repository.cloneRepository({
          ...cloneInput,
          git: remote && { ...remote, url: options.remotes?.[remote.url] ?? remote.url },
        });
      }
    : options.onClone
      ? async cloneInput => {
          await options.onClone?.(directoryHome(directory, homeRoot));
          return repository.cloneRepository({
            ...cloneInput,
            git: { ...cloneInput.git, url: pathToFileURL(origin).toString() },
          });
        }
      : cloneInput => repository.cloneRepository(cloneInput);
  const runRepository = {
    ...repository,
    cloneRepository: async (cloneInput: Parameters<typeof repository.cloneRepository>[0]) => {
      for (const detail of options.cloneProgress ?? []) cloneInput.onProgress?.(detail);
      return await cloneRepository(cloneInput);
    },
  };
  const run = (input: EnvironmentBuildInput, signal = new AbortController().signal) =>
    runEnvironmentBuild({
      input: underTempRoot(input),
      reporter: { setStep: step => steps.push(step), line: line => lines.push(line) },
      repository: runRepository,
      runGit: options.runGit ?? git,
      stopProcesses: async () => {
        stopped += 1;
      },
      cleanup: options.cleanup ?? removeBuildCredentials,
      retireScm: options.retireScm,
      writeStamp: (dir, stamp) => writeWorkspaceStamp(dir, true, stamp),
      signal,
      inherited: options.inherited ?? {
        PATH: process.env.PATH,
        ENVIRONMENT_BUILD_CREDENTIAL: 'jwt',
        HOME: '/root',
      },
      logPath: undefined,
      homeRoot,
    });
  return { run, lines, steps, stopped: () => stopped };
}

describe('environment build run', () => {
  it('waits for SCM retirement after stopping setup processes and before cleanup', async () => {
    const retirement = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    let cleaned = false;
    const h = harness({
      retireScm: async () => {
        expect(h.stopped()).toBe(1);
        expect(await fs.readFile(path.join(directory, 'setup-proof'), 'utf8')).toBe('prepared');
        retirement.resolve();
        await acknowledged.promise;
      },
      cleanup: async input => {
        cleaned = true;
        return removeBuildCredentials(input);
      },
    });
    const pending = h.run(buildInput({ commands: ['printf prepared > setup-proof'] }));
    await retirement.promise;
    expect(cleaned).toBe(false);
    acknowledged.resolve();
    expect(await pending).toMatchObject({ outcome: 'ready' });
    expect(cleaned).toBe(true);
  });

  it('does not publish a ready result when SCM retirement is not acknowledged', async () => {
    let cleaned = false;
    const h = harness({
      retireScm: async () => {
        throw new Error('retirement unavailable');
      },
      cleanup: async () => {
        cleaned = true;
        return null;
      },
    });
    expect(await h.run(buildInput())).toMatchObject({
      outcome: 'failed',
      step: 'cleanup',
      reason: 'cleanup_failed',
    });
    expect(h.stopped()).toBe(1);
    expect(cleaned).toBe(false);
  });

  it('accepts and executes a full 16,000-character environment script', async () => {
    const commands = [
      ('#' + 'x'.repeat(15900) + '\nprintf prepared > long-script-proof').padEnd(16000, ' '),
    ];
    const input = environmentBuildInputSchema.parse(buildInput({ commands }));
    expect(
      environmentBuildInputSchema.safeParse({ ...input, commands: [commands[0] + 'x'] }).success
    ).toBe(false);
    expect(await harness().run(input)).toMatchObject({ outcome: 'ready' });
    expect(await fs.readFile(path.join(directory, 'long-script-proof'), 'utf8')).toBe('prepared');
  });

  it('clones the default branch, pins its commit, runs setup in the fixed home and stamps', async () => {
    const h = harness();
    const result = await h.run(
      buildInput({
        commands: [
          'mkdir -p "$XDG_CACHE_HOME/tool" && echo "$PLAIN" > "$XDG_CACHE_HOME/tool/built"',
          'echo "token is $API_TOKEN"',
        ],
      })
    );

    expect(result).toEqual({
      outcome: 'ready',
      commit: tip,
      branch: 'main',
      setupDurationMs: expect.any(Number),
    });
    const home = directoryHome(directory, homeRoot);
    expect(await fs.readFile(path.join(home, '.cache', 'tool', 'built'), 'utf8')).toBe(
      'plain-value\n'
    );
    expect(await readWorkspaceStamp(directory)).toEqual({
      allocationId: '33333333-3333-4333-8333-333333333333',
      commit: tip,
    });
    expect(h.steps).toEqual(['clone', 'setup', 'cleanup']);
    expect(h.stopped()).toBe(1);
    expect(h.lines.join('\n')).not.toContain('secret-canary-value');
    expect(h.lines).toContain('token is [REDACTED]');
    expect(h.lines).toContain(`Default branch main at ${tip}`);
  });

  it('creates the XDG runtime directory with mode 0700 before setup commands run', async () => {
    const h = harness();
    const result = await h.run(
      buildInput({
        commands: ['printf ready > "$XDG_RUNTIME_DIR/probe"'],
      })
    );

    expect(result).toMatchObject({ outcome: 'ready' });
    const home = directoryHome(directory, homeRoot);
    const runtimeDirectory = path.join(home, '.run');
    expect(await fs.readFile(path.join(runtimeDirectory, 'probe'), 'utf8')).toBe('ready');
    expect((await fs.stat(runtimeDirectory)).mode & 0o777).toBe(0o700);
  });

  it('clones every repository of a V2 build, runs setup once at the cwd and stamps each root', async () => {
    const second = await secondOrigin();
    const input = v2Input(
      '/workspace',
      [
        {
          url: pathToFileURL(origin).toString(),
          directory: '/workspace/one',
          repoFullName: 'acme/one',
        },
        { url: second.url, directory: '/workspace/two', repoFullName: 'acme/two' },
      ],
      ['pwd > parent-pwd.txt']
    );

    const h = harness();
    const result = await h.run(input);

    expect(result).toEqual({
      outcome: 'ready',
      members: {
        members: [
          { repoFullName: 'acme/one', commit: tip, branch: 'main' },
          { repoFullName: 'acme/two', commit: second.tip, branch: 'main' },
        ],
      },
      setupDurationMs: expect.any(Number),
    });
    const cwd = path.join(root, 'workspace');
    expect(await fs.readFile(path.join(cwd, 'parent-pwd.txt'), 'utf8')).toBe(`${cwd}\n`);
    for (const [leaf, commit, readme] of [
      ['one', tip, 'one'],
      ['two', second.tip, 'two'],
    ] as const) {
      const child = path.join(cwd, leaf);
      expect(await fs.readFile(path.join(child, 'README'), 'utf8')).toBe(readme);
      expect(await readWorkspaceStamp(child)).toEqual({
        allocationId: '33333333-3333-4333-8333-333333333333',
        commit,
      });
    }
    // The cwd of several repositories is not a git root and is never stamped.
    expect(await readWorkspaceStamp(cwd)).toBeNull();
  });

  it('resolves each target with one rev-parse and shares one credential cleanup', async () => {
    const second = await secondOrigin();
    const input = v2Input('/workspace', [
      {
        url: pathToFileURL(origin).toString(),
        directory: '/workspace/one',
        repoFullName: 'acme/one',
      },
      { url: second.url, directory: '/workspace/two', repoFullName: 'acme/two' },
    ]);
    const revParses: Array<{ cwd: string | undefined; args: string[] }> = [];
    const cleanups: CleanupInput[] = [];
    const h = harness({
      runGit: (args, options) => {
        if (args[0] === 'rev-parse') revParses.push({ cwd: options?.cwd, args });
        return git(args, options);
      },
      cleanup: async cleanupInput => {
        cleanups.push(cleanupInput);
        return removeBuildCredentials(cleanupInput);
      },
    });

    const result = await h.run(input);

    expect(result).toMatchObject({
      outcome: 'ready',
      members: {
        members: [
          { repoFullName: 'acme/one', commit: tip, branch: 'main' },
          { repoFullName: 'acme/two', commit: second.tip, branch: 'main' },
        ],
      },
    });
    expect(revParses).toHaveLength(2);
    for (const leaf of ['one', 'two']) {
      const calls = revParses.filter(call => call.cwd === path.join(root, 'workspace', leaf));
      expect(calls).toHaveLength(1);
      expect(calls[0]?.args).toEqual(['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD']);
    }
    expect(cleanups).toHaveLength(2);
    const sharedCleanups = cleanups.filter(cleanup => cleanup.includeSharedCleanup !== false);
    expect(sharedCleanups).toHaveLength(1);
    expect(sharedCleanups[0]?.directory).toBe(path.join(root, 'workspace', 'one'));
    for (const cleanup of cleanups.filter(item => item !== sharedCleanups[0])) {
      expect(cleanup.includeSharedCleanup).toBe(false);
    }
  });

  it('fails the build at clone when rev-parse reports a detached HEAD', async () => {
    const h = harness({
      runGit: (args, options) => {
        if (args[0] === 'rev-parse') {
          const output =
            args.length > 2
              ? `${tip}\nHEAD\n`
              : args.includes('--abbrev-ref')
                ? 'HEAD\n'
                : `${tip}\n`;
          return Promise.resolve({ stdout: output, stderr: '', exitCode: 0 });
        }
        return git(args, options);
      },
    });

    const result = await h.run(buildInput({ commands: ['touch setup-ran'] }));

    expect(result).toEqual({
      outcome: 'failed',
      step: 'clone',
      reason: 'clone_failed',
      detail: 'default branch could not be resolved',
    });
    expect(await readWorkspaceStamp(directory)).toBeNull();
    expect(
      await fs.access(path.join(directory, 'setup-ran')).then(
        () => true,
        () => false
      )
    ).toBe(false);
  });

  it('fails the build at clone when rev-parse returns an invalid SHA', async () => {
    const h = harness({
      runGit: (args, options) => {
        if (args[0] === 'rev-parse') {
          const output =
            args.length > 2
              ? 'not-a-sha\nmain\n'
              : args.includes('--abbrev-ref')
                ? 'main\n'
                : 'not-a-sha\n';
          return Promise.resolve({ stdout: output, stderr: '', exitCode: 0 });
        }
        return git(args, options);
      },
    });

    const result = await h.run(buildInput({ commands: ['touch setup-ran'] }));

    expect(result).toEqual({
      outcome: 'failed',
      step: 'clone',
      reason: 'clone_failed',
      detail: 'default branch could not be resolved',
    });
    expect(await readWorkspaceStamp(directory)).toBeNull();
    expect(
      await fs.access(path.join(directory, 'setup-ran')).then(
        () => true,
        () => false
      )
    ).toBe(false);
  });

  it('reports a rev-parse timeout as a clone timeout instead of an unresolved default branch', async () => {
    const h = harness({
      runGit: (args, options) =>
        args[0] === 'rev-parse'
          ? Promise.resolve({
              exitCode: 124,
              stdout: '',
              stderr: '',
              terminationReason: 'timeout',
            })
          : git(args, options),
    });

    expect(await h.run(buildInput({ commands: ['touch setup-ran'] }))).toEqual({
      outcome: 'failed',
      step: 'clone',
      reason: 'clone_failed',
      detail: 'reading the repository commit timed out',
    });
    expect(await readWorkspaceStamp(directory)).toBeNull();
    expect(
      await fs.access(path.join(directory, 'setup-ran')).then(
        () => true,
        () => false
      )
    ).toBe(false);
  });

  it('names the failing repository in a V2 default-branch detail and clone progress lines', async () => {
    const second = await secondOrigin();
    const input = v2Input('/workspace', [
      {
        url: pathToFileURL(origin).toString(),
        directory: '/workspace/one',
        repoFullName: 'acme/one',
      },
      { url: second.url, directory: '/workspace/two', repoFullName: 'acme/two' },
    ]);
    const h = harness({
      cloneProgress: [
        'Cloning repository... Receiving objects: 45%',
        'Retrying clone (attempt 2 of 3)',
      ],
      runGit: (args, options) =>
        args[0] === 'rev-parse' && options?.cwd === path.join(root, 'workspace', 'two')
          ? Promise.resolve({ stdout: `${second.tip}\nHEAD\n`, stderr: '', exitCode: 0 })
          : git(args, options),
    });

    expect(await h.run(input)).toEqual({
      outcome: 'failed',
      step: 'clone',
      reason: 'clone_failed',
      detail: 'acme/two: default branch could not be resolved',
    });
    for (const repository of ['acme/one', 'acme/two']) {
      expect(h.lines).toContain(`${repository}: Cloning repository... Receiving objects: 45%`);
      expect(h.lines).toContain(`${repository}: Retrying clone (attempt 2 of 3)`);
    }
  });

  it('names the failing repository when a V2 clone fails before default-branch resolution', async () => {
    const input = v2Input('/workspace', [
      {
        url: pathToFileURL(origin).toString(),
        directory: '/workspace/one',
        repoFullName: 'acme/one',
      },
      {
        url: pathToFileURL(path.join(root, 'missing.git')).toString(),
        directory: '/workspace/two',
        repoFullName: 'acme/two',
      },
    ]);

    expect(await harness().run(input)).toEqual({
      outcome: 'failed',
      step: 'clone',
      reason: 'clone_failed',
      detail: 'acme/two: clone failed',
    });
  });

  it('passes the build signal and a bounded timeout to each target rev-parse', async () => {
    const second = await secondOrigin();
    const input = v2Input('/workspace', [
      {
        url: pathToFileURL(origin).toString(),
        directory: '/workspace/one',
        repoFullName: 'acme/one',
      },
      { url: second.url, directory: '/workspace/two', repoFullName: 'acme/two' },
    ]);
    const revParseOptions: Array<GitOptions | undefined> = [];
    const h = harness({
      runGit: (args, options) => {
        if (args[0] === 'rev-parse') revParseOptions.push(options);
        return git(args, options);
      },
    });

    const result = await h.run(input);

    expect(result).toMatchObject({ outcome: 'ready' });
    expect(revParseOptions).toHaveLength(2);
    for (const options of revParseOptions) {
      expect(options?.signal).toBeDefined();
      expect(options?.timeoutMs).toBe(LOCAL_GIT_TIMEOUT_MS);
    }
  });

  it('runs post-clone and cleanup git commands with a minimal environment and hardened config', async () => {
    const buildCredential = 'fixture-value';
    const decoy = path.join(root, 'decoy');
    const hostileConfig = path.join(root, 'hostile.gitconfig');
    execFileSync('git', ['init', '-q', '-b', 'main', decoy], { env: GIT_ENV });
    await fs.writeFile(path.join(decoy, 'README'), 'decoy');
    gitIn(decoy, 'add', 'README');
    gitIn(decoy, 'commit', '-q', '-m', 'decoy');
    gitIn(decoy, 'remote', 'add', 'origin', 'https://example.test/decoy.git');
    await fs.writeFile(hostileConfig, '[core]\n\tfsmonitor = false\n');
    const gitExecPath = execFileSync('git', ['--exec-path'], {
      env: GIT_ENV,
      encoding: 'utf8',
    }).trim();
    const hostile = {
      GIT_CONFIG: hostileConfig,
      GIT_DIR: path.join(decoy, '.git'),
      GIT_WORK_TREE: decoy,
      GIT_COMMON_DIR: path.join(decoy, '.git'),
      GIT_EXEC_PATH: gitExecPath,
      GIT_SSH_COMMAND: 'false',
      GIT_ASKPASS: path.join(root, 'askpass.sh'),
      GIT_PAGER: 'false',
    };
    const calls: Array<{ args: string[]; options: GitOptions | undefined }> = [];
    const h = harness({
      inherited: { PATH: process.env.PATH, ...hostile },
      runGit: (args, options) => {
        if (args[0] === 'rev-parse' || args[0] === 'remote' || args[0] === 'reflog') {
          calls.push({ args, options });
        }
        return git(args, options);
      },
    });

    const result = await h.run(
      buildInput({
        git: { url: pathToFileURL(origin).toString(), token: buildCredential },
        env: { SAFE_PROFILE: 'kept', ...hostile },
        secretKeys: [],
        commands: [`git remote set-url origin 'https://example.test/updated.git'`],
      })
    );

    expect(result).toMatchObject({ outcome: 'ready' });
    const revParses = calls.filter(call => call.args[0] === 'rev-parse');
    const cleanupCalls = calls.filter(
      call => call.args[0] === 'remote' || call.args[0] === 'reflog'
    );
    expect(revParses).toHaveLength(1);
    expect(cleanupCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of [...revParses, ...cleanupCalls]) {
      expect(call.options?.inheritEnv).toBe(false);
      expect(call.options?.env).toEqual({
        ...(process.env.PATH === undefined ? {} : { PATH: process.env.PATH }),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ATTR_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_LFS_SKIP_SMUDGE: '1',
      });
      expect(call.options?.configArgs).toEqual(
        expect.arrayContaining([
          '--no-pager',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.sshCommand=false',
          '-c',
          'protocol.ext.allow=never',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.attributesFile=/dev/null',
          '-c',
          'filter.lfs.smudge=',
          '-c',
          'filter.lfs.clean=',
          '-c',
          'filter.lfs.process=',
          '-c',
          'filter.lfs.required=false',
        ])
      );
    }
    expect(gitIn(directory, 'remote', 'get-url', 'origin')).toBe(pathToFileURL(origin).toString());
    expect(gitIn(directory, 'reflog', '--all')).toBe('');
  });

  it('clones and cleans up with bounded concurrency and preserves order', async () => {
    const members = Array.from({ length: 6 }, (_, index) => ({
      url: pathToFileURL(origin).toString(),
      directory: `/workspace/m${index}`,
      repoFullName: `acme/m${index}`,
    }));
    let cloneActive = 0;
    let maxClones = 0;
    let cleanupActive = 0;
    let maxCleanups = 0;
    const h = harness({
      onClone: async () => {
        cloneActive += 1;
        maxClones = Math.max(maxClones, cloneActive);
        await new Promise<void>(resolve => setTimeout(resolve, 5));
        cloneActive -= 1;
      },
      cleanup: async cleanupInput => {
        cleanupActive += 1;
        maxCleanups = Math.max(maxCleanups, cleanupActive);
        await new Promise<void>(resolve => setTimeout(resolve, 5));
        try {
          return await removeBuildCredentials(cleanupInput);
        } finally {
          cleanupActive -= 1;
        }
      },
    });

    const result = await h.run(v2Input('/workspace', members));

    expect(result).toMatchObject({
      outcome: 'ready',
      members: {
        members: members.map(member => ({
          repoFullName: member.repoFullName,
          commit: tip,
          branch: 'main',
        })),
      },
    });
    expect(maxClones).toBeGreaterThan(1);
    expect(maxClones).toBeLessThanOrEqual(ENVIRONMENT_BUILD_CONCURRENCY);
    expect(maxCleanups).toBeGreaterThan(1);
    expect(maxCleanups).toBeLessThanOrEqual(ENVIRONMENT_BUILD_CONCURRENCY);
  });

  it('builds a one-repository V2 environment at /workspace/<leaf>, the cwd and home a session has', async () => {
    const input = v2Input(
      '/workspace/widgets',
      [
        {
          url: pathToFileURL(origin).toString(),
          directory: '/workspace/widgets',
          repoFullName: 'acme/widgets',
        },
      ],
      ['pwd > pwd.txt && echo "$XDG_CACHE_HOME" > cache.txt']
    );
    const cwd = path.join(root, 'workspace', 'widgets');

    const result = await harness().run(input);

    expect(result).toMatchObject({
      outcome: 'ready',
      members: { members: [{ repoFullName: 'acme/widgets', commit: tip, branch: 'main' }] },
    });
    expect(await fs.readFile(path.join(cwd, 'pwd.txt'), 'utf8')).toBe(`${cwd}\n`);
    expect(await fs.readFile(path.join(cwd, 'cache.txt'), 'utf8')).toBe(
      `${path.join(directoryHome(cwd, homeRoot), '.cache')}\n`
    );
    expect(await readWorkspaceStamp(cwd)).toEqual({
      allocationId: '33333333-3333-4333-8333-333333333333',
      commit: tip,
    });
  });

  it('removes every repository token from every root, and a token that remains fails the build', async () => {
    const second = await secondOrigin();
    const tokens = ['gho_firstbuildtokencanary12345', 'gho_secondbuildtokencanary6789'];
    const members = (commands: string[]) =>
      v2Input(
        '/workspace',
        [
          {
            url: 'https://github.com/acme/one.git',
            directory: '/workspace/one',
            repoFullName: 'acme/one',
            token: tokens[0],
          },
          {
            url: 'https://github.com/acme/two.git',
            directory: '/workspace/two',
            repoFullName: 'acme/two',
            token: tokens[1],
          },
        ],
        commands
      );
    const cwd = path.join(root, 'workspace');
    const remotes = {
      'https://github.com/acme/one.git': pathToFileURL(origin).toString(),
      'https://github.com/acme/two.git': second.url,
    };
    const metadata = ['one', 'two'].map(leaf => path.join(cwd, leaf, '.git', 'config'));

    expect((await harness({ remotes }).run(members([]))).outcome).toBe('ready');
    for (const file of metadata) {
      const text = await fs.readFile(file, 'utf8');
      for (const token of tokens) expect(text).not.toContain(token);
    }

    await fs.rm(path.join(root, 'workspace'), { recursive: true, force: true });
    // Setup leaves the first token in the second root, where cleanup must find it.
    const leaked = members([
      `git -C two config remote.origin.pushurl https://x:${tokens[0]}@host/two`,
    ]);
    expect(await harness({ remotes }).run(leaked)).toEqual({
      outcome: 'failed',
      step: 'cleanup',
      reason: 'cleanup_failed',
      detail: 'a credential remained in Git metadata',
    });
  });

  it('removes the repository credential before it reports ready', async () => {
    const h = harness();
    const token = 'gho_buildtokencanary1234567890';
    const url = pathToFileURL(origin).toString();
    // A file URL ignores credentials, so the token only appears where cleanup must remove it.
    const result = await h.run(
      buildInput({ git: { url, token }, commands: [`git config credential.helper store`] })
    );

    expect(result.outcome).toBe('ready');
    expect(gitIn(directory, 'remote', 'get-url', 'origin')).toBe(url);
    expect(await fs.readFile(path.join(directory, '.git', 'config'), 'utf8')).not.toContain(token);
    expect(gitIn(directory, 'reflog', '--all')).toBe('');
  });
  it('prepares build authentication', async () => {
    let recordPresentAtClone = false;
    const h = harness({
      onClone: async home => {
        recordPresentAtClone = await fs.access(gitCredentialRecordPath(home)).then(
          () => true,
          () => false
        );
      },
    });
    const result = await h.run(
      buildInput({
        git: {
          url: 'https://github.com/acme/widgets.git',
          token: 'build-token',
          platform: 'github',
        },
      })
    );
    const recordPath = gitCredentialRecordPath(directoryHome(directory, homeRoot));

    expect(result.outcome).toBe('ready');
    expect(recordPresentAtClone).toBe(true);
    expect(
      await fs.access(recordPath).then(
        () => true,
        () => false
      )
    ).toBe(false);
  });

  it('fails cleanup instead of reporting ready when a credential remains', async () => {
    const h = harness({ cleanup: async () => 'a credential remained in Git metadata' });

    expect(await h.run(buildInput())).toEqual({
      outcome: 'failed',
      step: 'cleanup',
      reason: 'cleanup_failed',
      detail: 'a credential remained in Git metadata',
    });
    expect(await readWorkspaceStamp(directory)).toBeNull();
  });

  it('does not stamp a build when a snapshot credential Git command times out', async () => {
    const h = harness({
      runGit: (args, options) =>
        args[0] === 'reflog' && options?.timeoutMs === 30_000
          ? Promise.resolve({ exitCode: 124, stdout: '', stderr: '', terminationReason: 'timeout' })
          : git(args, options),
    });

    expect(await h.run(buildInput())).toEqual({
      outcome: 'failed',
      step: 'cleanup',
      reason: 'cleanup_failed',
      detail: 'repository credential could not be removed',
    });
    expect(await readWorkspaceStamp(directory)).toBeNull();
  });
  it('reports an unavailable cleanup', async () => {
    const home = directoryHome(directory, homeRoot);
    const recordPath = gitCredentialRecordPath(home);
    await fs.mkdir(path.join(recordPath, 'child'), { recursive: true });

    expect(
      await removeBuildCredentials({
        git: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        directory,
        home,
        bareUrl: 'https://github.com/acme/widgets.git',
        canaries: [],
        logPath: undefined,
      })
    ).toBe('build Git credential record could not be removed');
  });

  it('reports a wrapper log that cannot be truncated', async () => {
    const home = directoryHome(directory, homeRoot);
    const logPath = path.join(root, 'log-directory');
    await fs.mkdir(logPath, { recursive: true });

    expect(
      await removeBuildCredentials({
        git: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        directory,
        home,
        bareUrl: 'https://github.com/acme/widgets.git',
        canaries: [],
        logPath,
      })
    ).toBe('builder log could not be truncated');
  });

  it('reports a failing or timed-out setup command with its step', async () => {
    const h = harness();
    expect(await h.run(buildInput({ commands: ['exit 3'] }))).toEqual({
      outcome: 'failed',
      step: 'setup',
      reason: 'setup_failed',
    });
    expect(h.lines.some(line => line.includes('Build command 1 failed (exit 3)'))).toBe(true);
  });

  it('rejects an unsupported token-bearing URL before installing credentials', async () => {
    const h = harness();
    const result = await h.run(
      v2Input('/workspace', [
        {
          url: 'ftp://example.test/acme/widgets.git',
          directory: '/workspace/widgets',
          repoFullName: 'acme/widgets',
          token: 'build-token',
        },
      ])
    );

    expect(result).toEqual({
      outcome: 'failed',
      step: 'clone',
      reason: 'clone_failed',
      detail: 'acme/widgets: clone failed',
    });
    const home = directoryHome(path.join(root, 'workspace'), homeRoot);
    expect(
      await fs.access(gitCredentialRecordPath(home)).then(
        () => true,
        () => false
      )
    ).toBe(false);
  });

  it('reports a clone failure for an unreachable repository', async () => {
    const h = harness();
    expect(
      await h.run(
        buildInput({ git: { url: pathToFileURL(path.join(root, 'missing.git')).toString() } })
      )
    ).toMatchObject({ outcome: 'failed', step: 'clone', reason: 'clone_failed' });
  });

  it('stops a canceled build without running further setup', async () => {
    const h = harness();
    const controller = new AbortController();
    const result = h.run(
      buildInput({ commands: ['sleep 5', 'touch should-not-run'] }),
      controller.signal
    );
    setTimeout(() => controller.abort(), 200);

    expect(await result).toMatchObject({ outcome: 'failed', reason: 'canceled' });
    expect(await fs.stat(path.join(directory, 'should-not-run')).catch(() => null)).toBeNull();
  });
});

describe('builder setup environment', () => {
  it('drops the build credential and runtime names and keeps caches under the fixed home', () => {
    const env = builderSetupEnvironment({
      inherited: {
        PATH: '/bin',
        ENVIRONMENT_BUILD_CREDENTIAL: 'jwt',
        KILO_RUNTIME_CLI_PATH: '/opt/kilo',
        HOME: '/root',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: 'store',
      },
      vars: {
        FOO: 'bar',
        KILO_ENVIRONMENT_BUILD: '0',
        XDG_CACHE_HOME: '/elsewhere',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: 'store',
      },
      home: '/home/abc',
      directory: '/workspace/app',
      isV2: false,
    });

    expect(env).toEqual({
      PATH: '/bin',
      FOO: 'bar',
      PWD: '/workspace/app',
      HOME: '/home/abc',
      XDG_DATA_HOME: '/home/abc/.local/share',
      XDG_CONFIG_HOME: '/home/abc/.config',
      XDG_CACHE_HOME: '/home/abc/.cache',
      XDG_STATE_HOME: '/home/abc/.local/state',
      XDG_RUNTIME_DIR: '/home/abc/.run',
      KILO_PLATFORM: 'cloud-agent',
      ...SYSTEM_GIT_CONFIG_ENV,
      GIT_TERMINAL_PROMPT: '0',
      KILO_ENVIRONMENT_BUILD: '1',
    });
  });

  it('uses the platform home from the inherited and profile environments', () => {
    const env = builderSetupEnvironment({
      inherited: {
        PATH: '/bin',
        SESSION_HOME: '/tmp/other-home',
        SESSION_ID: 'other-session',
        pnpm_config_store_dir: '/tmp/store',
        API_KEY: 'kept',
      },
      vars: {
        FOO: 'bar',
        SESSION_HOME: '/tmp/var-home',
        SESSION_ID: 'var-session',
        pnpm_config_store_dir: '/tmp/var-store',
      },
      home: '/home/abc',
      directory: '/workspace/app',
      isV2: false,
    });

    expect(env.HOME).toBe('/home/abc');
    expect(env.API_KEY).toBe('kept');
    expect(env).not.toHaveProperty('SESSION_HOME');
    expect(env).not.toHaveProperty('SESSION_ID');
    expect(env).not.toHaveProperty('pnpm_config_store_dir');
    expect(env.FOO).toBe('bar');
  });

  it('keeps inherited PATH and CA bundle while blocking profile overrides and injections', () => {
    const withInherited = builderSetupEnvironment({
      inherited: {
        PATH: '/usr/local/bin:/usr/bin',
        NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/container-ca.pem',
        SAFE_INHERITED: 'kept',
      },
      vars: {
        PATH: '/tmp/profile-bin',
        NODE_EXTRA_CA_CERTS: '/tmp/profile-ca.pem',
        SAFE_PROFILE: 'kept',
      },
      home: '/home/abc',
      directory: '/workspace/app',
      isV2: false,
    });

    expect(withInherited.PATH).toBe('/usr/local/bin:/usr/bin');
    expect(withInherited.NODE_EXTRA_CA_CERTS).toBe('/etc/ssl/certs/container-ca.pem');
    expect(withInherited.SAFE_INHERITED).toBe('kept');
    expect(withInherited.SAFE_PROFILE).toBe('kept');

    const withoutInherited = builderSetupEnvironment({
      inherited: { SAFE_INHERITED: 'kept' },
      vars: {
        PATH: '/tmp/profile-bin',
        NODE_EXTRA_CA_CERTS: '/tmp/profile-ca.pem',
      },
      home: '/home/abc',
      directory: '/workspace/app',
      isV2: false,
    });

    expect(withoutInherited).not.toHaveProperty('PATH');
    expect(withoutInherited).not.toHaveProperty('NODE_EXTRA_CA_CERTS');
    expect(withoutInherited.SAFE_INHERITED).toBe('kept');
  });

  it('strips loader, interpreter-startup, and shell-hook names from inherited and profile env', () => {
    const env = builderSetupEnvironment({
      inherited: {
        PATH: '/usr/bin',
        LD_PRELOAD: '/tmp/inherited.so',
        DYLD_INSERT_LIBRARIES: '/tmp/inherited.dylib',
        'BASH_FUNC_inherited%%': '() { echo inherited; }',
        BASH_ENV: '/tmp/inherited.sh',
        NODE_OPTIONS: '--require /tmp/inherited.js',
      },
      vars: {
        SAFE_PROFILE: 'kept',
        LD_PRELOAD: '/tmp/profile.so',
        LD_LIBRARY_PATH: '/tmp/profile-lib',
        DYLD_INSERT_LIBRARIES: '/tmp/profile.dylib',
        'BASH_FUNC_exported%%': '() { echo profile; }',
        BASH_ENV: '/tmp/profile.sh',
        ENV: '/tmp/profile-env.sh',
        NODE_OPTIONS: '--import /tmp/profile.js',
      },
      home: '/home/abc',
      directory: '/workspace/app',
      isV2: false,
    });

    expect(env.PATH).toBe('/usr/bin');
    expect(env.SAFE_PROFILE).toBe('kept');
    for (const name of [
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES',
      'BASH_FUNC_inherited%%',
      'BASH_FUNC_exported%%',
      'BASH_ENV',
      'ENV',
      'NODE_OPTIONS',
    ]) {
      expect(env).not.toHaveProperty(name);
    }
  });

  it('strips bare GIT_CONFIG and repository-selection Git variables from inherited and profile env', () => {
    const hostile = {
      GIT_CONFIG: '/tmp/hostile.gitconfig',
      ...Object.fromEntries(REPOSITORY_SELECTION_GIT_ENV_VARS.map(name => [name, `/tmp/${name}`])),
    };
    const env = builderSetupEnvironment({
      inherited: { PATH: '/bin', SAFE_INHERITED: 'kept', ...hostile },
      vars: { SAFE_PROFILE: 'kept', ...hostile },
      home: '/home/abc',
      directory: '/workspace/app',
      isV2: false,
    });

    expect(env.PATH).toBe('/bin');
    expect(env.SAFE_INHERITED).toBe('kept');
    expect(env.SAFE_PROFILE).toBe('kept');
    for (const name of ['GIT_CONFIG', ...REPOSITORY_SELECTION_GIT_ENV_VARS]) {
      expect(env, name).not.toHaveProperty(name);
    }
  });

  it('renders setup events without repeating command text', () => {
    expect(
      setupEventLine({
        type: CONTROL_PLANE_SETUP_EVENTS.started,
        properties: { command: 1, commandCount: 2 },
      })
    ).toBe('▶ Setup command 1 of 2');
  });
});

describe('builder process stop', () => {
  it('refuses to signal processes outside a builder container', async () => {
    const refusal = await stopOtherProcesses({ pid: 4242, kill: () => undefined }).catch(
      (error: unknown) => error
    );
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toContain('Refusing to stop processes');
  });

  it('terminates then kills every other process when it is PID 1', async () => {
    const signals: string[] = [];
    await stopOtherProcesses({
      pid: 1,
      kill: (target, signal) => signals.push(`${target}:${signal}`),
      sleep: async () => undefined,
    });
    expect(signals).toEqual(['-1:SIGTERM', '-1:SIGKILL']);
  });

  it('returns without waiting or sending SIGKILL when no other process exists', async () => {
    const signals: string[] = [];
    let slept = false;
    await stopOtherProcesses({
      pid: 1,
      kill: (target, signal) => {
        signals.push(`${target}:${signal}`);
        const error = new Error('no such process') as NodeJS.ErrnoException;
        error.code = 'ESRCH';
        if (signal === 'SIGTERM') throw error;
      },
      sleep: async () => {
        slept = true;
      },
    });
    expect(signals).toEqual(['-1:SIGTERM']);
    expect(slept).toBe(false);
  });

  it('propagates non-ESRCH signal errors', async () => {
    const error = new Error('operation not permitted') as NodeJS.ErrnoException;
    error.code = 'EPERM';
    const result = await stopOtherProcesses({
      pid: 1,
      kill: () => {
        throw error;
      },
      sleep: async () => undefined,
    }).catch((caught: unknown) => caught);
    expect(result).toBe(error);
  });
});

describe('build reporter', () => {
  it('delivers short-line output in valid batches without losing later lines', async () => {
    const received: string[] = [];
    const reporter = createBuildReporter({
      client: {
        events: async batch => {
          const parsed = environmentBuildEventsSchema.parse(batch);
          received.push(...(parsed.logs ?? []));
          return { action: 'continue' };
        },
      },
      intervalMs: 60_000,
      onCancel: () => undefined,
      log: () => undefined,
    });
    const lines = Array.from({ length: 650 }, (_, i) => `line ${i}`);
    lines.forEach(line => reporter.line(line));
    await reporter.flush();
    expect(received).toEqual(lines.slice(0, 512));
    await reporter.flush();
    expect(received).toEqual(lines);
  });

  it('replays an unconfirmed step and line batch under its original sequence after a failure', async () => {
    const batches: EnvironmentBuildEvents[] = [];
    let fail = true;
    const reporter = createBuildReporter({
      client: {
        events: async batch => {
          if (fail) {
            fail = false;
            throw new Error('offline');
          }
          batches.push(batch);
          return { action: 'continue' };
        },
      },
      intervalMs: 60_000,
      onCancel: () => undefined,
      log: () => undefined,
    });
    reporter.setStep('setup');
    reporter.line('one');
    await reporter.flush();
    reporter.line('two');
    await reporter.flush();
    await reporter.flush();

    expect(batches).toEqual([
      { sequence: 0, step: 'setup', logs: ['one'] },
      { sequence: 1, logs: ['two'] },
    ]);
  });

  it('aborts the build on a cancel reply', async () => {
    let canceled = false;
    const reporter = createBuildReporter({
      client: { events: async () => ({ action: 'cancel' }) },
      intervalMs: 60_000,
      onCancel: () => {
        canceled = true;
      },
      log: () => undefined,
    });
    await reporter.flush();
    expect(canceled).toBe(true);
  });
});

describe('environment build LFS filter disablement', () => {
  const LFS_POINTER = [
    'version https://git-lfs.github.com/spec/v1',
    'oid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393',
    'size 12345',
    '',
  ].join('\n');

  it('clones an untrusted LFS repository without running system filters', async () => {
    const lfsOrigin = path.join(root, 'lfs-origin.git');
    const author = path.join(root, 'lfs-author');
    const marker = path.join(root, 'lfs-filter-ran');
    const script = path.join(root, 'lfs-filter.sh');
    await fs.writeFile(script, `#!/bin/sh\nprintf ran > '${marker}'\nexit 1\n`, { mode: 0o755 });
    const systemConfig = path.join(root, 'system.gitconfig');
    await fs.writeFile(
      systemConfig,
      `[filter "lfs"]\n\tsmudge = '${script}'\n\tclean = '${script}'\n\trequired = true\n`
    );
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', lfsOrigin], { env: GIT_ENV });
    execFileSync('git', ['clone', '-q', lfsOrigin, author], { env: GIT_ENV, stdio: 'ignore' });
    await fs.writeFile(path.join(author, '.gitattributes'), '*.bin filter=lfs\n');
    await fs.writeFile(
      path.join(author, '.lfsconfig'),
      '[lfs]\n\turl = https://example.test/lfs-should-not-contact\n'
    );
    await fs.writeFile(path.join(author, 'asset.bin'), LFS_POINTER);
    gitIn(author, 'add', '.gitattributes', '.lfsconfig', 'asset.bin');
    gitIn(author, 'commit', '-q', '-m', 'add lfs pointer');
    gitIn(author, 'push', '-q', 'origin', 'HEAD:main');

    const h = harness({
      runGit: (args, options) =>
        git(args, {
          ...options,
          env: {
            PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
            ...options?.env,
            GIT_CONFIG_SYSTEM: systemConfig,
          },
          inheritEnv: false,
        }),
    });
    const result = await h.run(buildInput({ git: { url: pathToFileURL(lfsOrigin).toString() } }));

    expect(result).toMatchObject({ outcome: 'ready' });
    expect(await fs.readFile(path.join(directory, 'asset.bin'), 'utf8')).toBe(LFS_POINTER);
    expect(await fs.stat(marker).catch(() => undefined)).toBeUndefined();
  });
});
