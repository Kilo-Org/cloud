import { expect, it, spyOn } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { git, type ExecResult, type ProcessOptions } from '../utils.js';
import { fetchIsolatedWorkspace, setIsolatedWorkspaceHead } from './workspace-network-git.js';
import { REVIEW_ALL_HEADS_REFSPEC, REVIEW_HISTORY_STEPS } from '../git-review-ref.js';
import { handOverWorkspace, runWorkloadGit } from './workload-identity.js';

type GitRunner = (args: string[], options: ProcessOptions) => Promise<ExecResult>;

async function gitOutput(
  directory: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<string> {
  const result = await git(args, { cwd: directory, inheritEnv: false, env });
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

async function createFetchFixture(
  root: string,
  commitCount: number,
  shallow = false,
  partial = false
) {
  const home = path.join(root, 'home');
  await fs.mkdir(home);
  const env = {
    ...process.env,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const source = path.join(root, 'source');
  const checkout = path.join(root, 'checkout');
  await fs.mkdir(source);
  await gitOutput(source, ['init', '-b', 'main'], env);
  for (let index = 0; index < commitCount; index++) {
    await fs.writeFile(path.join(source, `file-${index}.txt`), `content-${index}\n`.repeat(128));
    await gitOutput(source, ['add', '.'], env);
    await gitOutput(
      source,
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        'commit',
        '-m',
        `commit ${index}`,
      ],
      env
    );
  }
  if (partial) await gitOutput(source, ['config', 'uploadpack.allowFilter', 'true'], env);
  await gitOutput(
    root,
    partial
      ? [
          'clone',
          '--filter=blob:none',
          ...(shallow ? ['--depth=1'] : []),
          '--no-checkout',
          '--no-local',
          '--quiet',
          pathToFileURL(source).href,
          checkout,
        ]
      : shallow
        ? [
            'clone',
            '--depth',
            '1',
            '--no-hardlinks',
            '--quiet',
            pathToFileURL(source).href,
            checkout,
          ]
        : ['clone', '--no-hardlinks', '--quiet', source, checkout],
    env
  );
  const oldRevision = await gitOutput(checkout, ['rev-parse', 'HEAD'], env);
  return { env, source, checkout, oldRevision };
}

async function advanceFetchFixture(fixture: Awaited<ReturnType<typeof createFetchFixture>>) {
  await fs.writeFile(path.join(fixture.source, 'remote.txt'), 'remote\n');
  await gitOutput(fixture.source, ['add', '.'], fixture.env);
  await gitOutput(
    fixture.source,
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'remote'],
    fixture.env
  );
  return gitOutput(fixture.source, ['rev-parse', 'HEAD'], fixture.env);
}

function isolatedFetchInput(
  fixture: Awaited<ReturnType<typeof createFetchFixture>>,
  onRemote: (args: string[], options: ProcessOptions, result: ExecResult) => Promise<void>,
  localCalls: string[][]
) {
  const runner: GitRunner = (args, options) =>
    git(args, {
      ...options,
      inheritEnv: false,
      env: { ...fixture.env, ...options.env },
    });
  const input = {
    remoteUrl: pathToFileURL(fixture.source).href,
    remoteConfig: [],
    remoteEnv: {},
    options: { cwd: fixture.checkout, inheritEnv: false },
    workloadGid: process.getgid?.() ?? 0,
    runRemote: async (args: string[], options: ProcessOptions) => {
      const result = await runner(args, options);
      await onRemote(args, options, result);
      return result;
    },
    runLocal: (args: string[], options: ProcessOptions) => {
      localCalls.push(args);
      return runner(args, options);
    },
  };
  return input;
}

type SnapshotFixture = {
  root: string;
  workspace: string;
  objects: string;
  remoteCalls: string[][];
  localCalls: string[][];
  input: Parameters<typeof fetchIsolatedWorkspace>[0];
};

async function createSnapshotFixture(
  root: string,
  onRemote?: (args: string[]) => Promise<void> | void
): Promise<SnapshotFixture> {
  const workspace = path.join(await fs.realpath(root), 'workspace');
  const objects = path.join(workspace, '.git', 'objects');
  await fs.mkdir(path.join(objects, 'info'), { recursive: true });
  await fs.mkdir(path.join(objects, 'pack'), { recursive: true });
  const remoteCalls: string[][] = [];
  const localCalls: string[][] = [];
  const commit = 'a'.repeat(40);
  const ok = (stdout = ''): ExecResult => ({ stdout, stderr: '', exitCode: 0 });
  const input: SnapshotFixture['input'] = {
    remoteUrl: 'https://example.test/repository.git',
    remoteConfig: [],
    remoteEnv: {},
    options: { cwd: workspace, inheritEnv: false },
    workloadGid: process.getgid?.() ?? 0,
    runRemote: async (args: string[]) => {
      remoteCalls.push(args);
      if (args.includes('bundle') && args.includes('create')) {
        await fs.writeFile(args.find(arg => arg.endsWith('.bundle')) ?? args[args.length - 1], '');
      }
      await onRemote?.(args);
      return ok();
    },
    runLocal: async (args: string[]) => {
      localCalls.push(args);
      if (args[0] === 'rev-parse') return ok(`false\n${objects}`);
      if (args[0] === 'for-each-ref') return ok(`commit ${commit}`);
      return ok();
    },
  };
  return { root, workspace, objects, remoteCalls, localCalls, input };
}

const SNAPSHOT_OBJECT_NAMES = Array.from(
  { length: 4 },
  (_, index) => `${index.toString(16).padStart(2, '0')}${'a'.repeat(36)}`
);

async function populateSnapshotDirectory(directory: string, names = SNAPSHOT_OBJECT_NAMES) {
  await fs.mkdir(directory, { recursive: true });
  await Promise.all(
    names.map((name, index) => fs.writeFile(path.join(directory, name), `snapshot-${index}\n`))
  );
}

it('copies snapshot files concurrently across pack and loose directories with bounded overlap', async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'workspace-network-git-snapshot-concurrent-')
  );
  try {
    const fixture = await createSnapshotFixture(root);
    for (const name of ['aa', 'bb', 'cc', 'dd', 'ee']) {
      await populateSnapshotDirectory(path.join(fixture.objects, name));
    }
    await populateSnapshotDirectory(path.join(fixture.objects, 'pack'), [
      'pack-1.pack',
      'pack-1.idx',
      'pack-2.pack',
      'pack-2.idx',
    ]);
    const realCopyFile = fs.copyFile.bind(fs);
    let active = 0;
    let maxActive = 0;
    let copyCount = 0;
    let releaseGate!: () => void;
    let gateTimeout!: ReturnType<typeof setTimeout>;
    const gate = new Promise<void>((resolve, reject) => {
      gateTimeout = setTimeout(
        () => reject(new Error('snapshot copies did not overlap across directories')),
        1500
      );
      releaseGate = () => {
        clearTimeout(gateTimeout);
        resolve();
      };
    });
    const copy = spyOn(fs, 'copyFile').mockImplementation(async (source, destination, mode) => {
      copyCount += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (active >= 8) releaseGate();
      try {
        await gate;
        await new Promise<void>(resolve => setImmediate(resolve));
        await realCopyFile(source, destination, mode);
      } finally {
        active -= 1;
      }
    });
    try {
      expect(await fetchIsolatedWorkspace(fixture.input, undefined)).toMatchObject({ exitCode: 0 });
      expect(copyCount).toBe(24);
      expect(maxActive).toBeGreaterThanOrEqual(8);
      expect(maxActive).toBeLessThanOrEqual(16);
      expect(fixture.remoteCalls.some(args => args.includes('bundle'))).toBe(false);
      expect(fixture.localCalls.some(args => args.includes('fetch'))).toBe(true);
    } finally {
      clearTimeout(gateTimeout);
      copy.mockRestore();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('skips ignored loose names in a snapshot but still rejects symlinked ones', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-network-git-snapshot-ignored-'));
  try {
    const fixture = await createSnapshotFixture(root);
    const fanout = path.join(fixture.objects, 'ab');
    await populateSnapshotDirectory(fanout, ['a'.repeat(38)]);
    await fs.writeFile(path.join(fanout, 'README'), 'ignored\n');
    const realCopyFile = fs.copyFile.bind(fs);
    let copyCount = 0;
    const copy = spyOn(fs, 'copyFile').mockImplementation(async (source, destination, mode) => {
      copyCount += 1;
      await realCopyFile(source, destination, mode);
    });
    try {
      expect(await fetchIsolatedWorkspace(fixture.input, undefined)).toMatchObject({ exitCode: 0 });
      expect(copyCount).toBe(1);
      expect(fixture.remoteCalls.some(args => args.includes('bundle'))).toBe(false);
    } finally {
      copy.mockRestore();
    }
    await fs.symlink(path.join(root, 'untrusted'), path.join(fanout, 'ignored-link'));
    expect(await fetchIsolatedWorkspace(fixture.input, undefined)).toMatchObject({ exitCode: 0 });
    expect(fixture.remoteCalls.some(args => args.includes('bundle'))).toBe(true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('drains in-flight snapshot copies before starting the full-fetch fallback', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-network-git-snapshot-drain-'));
  try {
    let goodReleased = false;
    let fallbackBeforeRelease = false;
    const fixture = await createSnapshotFixture(root, args => {
      if (
        !goodReleased &&
        (args.includes('fetch') || (args.includes('bundle') && args.includes('create')))
      ) {
        fallbackBeforeRelease = true;
      }
    });
    await populateSnapshotDirectory(path.join(fixture.objects, 'aa'), ['a'.repeat(38)]);
    await populateSnapshotDirectory(path.join(fixture.objects, 'bb'), ['b'.repeat(38)]);
    let resolveGoodStarted!: () => void;
    const goodStarted = new Promise<void>(resolve => {
      resolveGoodStarted = resolve;
    });
    let resolveBadThrew!: () => void;
    const badThrew = new Promise<void>(resolve => {
      resolveBadThrew = resolve;
    });
    let releaseGood!: () => void;
    const goodGate = new Promise<void>(resolve => {
      releaseGood = resolve;
    });
    const realCopyFile = fs.copyFile.bind(fs);
    const copy = spyOn(fs, 'copyFile').mockImplementation(async (source, destination, mode) => {
      if (String(destination).includes(`${path.sep}bb${path.sep}`)) {
        await goodStarted;
        resolveBadThrew();
        throw new Error('copy failed');
      }
      if (String(destination).includes(`${path.sep}aa${path.sep}`)) {
        resolveGoodStarted();
        await goodGate;
        goodReleased = true;
      }
      await realCopyFile(source, destination, mode);
    });
    try {
      let settled = false;
      const fetch = fetchIsolatedWorkspace(fixture.input, undefined).then(result => {
        settled = true;
        return result;
      });
      await badThrew;
      await Promise.race([
        fetch.then(() => undefined),
        new Promise(resolve => setTimeout(resolve, 75)),
      ]);
      expect(fallbackBeforeRelease).toBe(false);
      expect(settled).toBe(false);
      releaseGood();
      expect(await fetch).toMatchObject({ exitCode: 0 });
      expect(fallbackBeforeRelease).toBe(false);
      expect(fixture.remoteCalls.some(args => args.includes('bundle'))).toBe(true);
    } finally {
      releaseGood();
      copy.mockRestore();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('stops scheduling snapshot copies in sibling directories once one directory fails', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-network-git-snapshot-stop-'));
  try {
    const fixture = await createSnapshotFixture(root);
    const names = Array.from(
      { length: 24 },
      (_, index) => `${index.toString(16).padStart(2, '0')}${'a'.repeat(36)}`
    );
    await populateSnapshotDirectory(path.join(fixture.objects, 'aa'), names);
    const badDirectory = path.join(fixture.objects, 'bb');
    await fs.mkdir(badDirectory);
    await fs.symlink(path.join(root, 'untrusted'), path.join(badDirectory, 'b'.repeat(38)));
    const realCopyFile = fs.copyFile.bind(fs);
    let active = 0;
    let copyCount = 0;
    let releaseGate!: () => void;
    let signalGate!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    const gateReached = new Promise<void>(resolve => {
      signalGate = resolve;
    });
    const copy = spyOn(fs, 'copyFile').mockImplementation(async (source, destination, mode) => {
      copyCount += 1;
      active += 1;
      if (active >= 4) signalGate();
      try {
        await gate;
        await realCopyFile(source, destination, mode);
      } finally {
        active -= 1;
      }
    });
    try {
      let settled = false;
      const fetch = fetchIsolatedWorkspace(fixture.input, undefined).then(result => {
        settled = true;
        return result;
      });
      const outcome = await Promise.race([
        gateReached.then(() => 'gate' as const),
        fetch.then(() => 'settled' as const),
      ]);
      if (outcome === 'gate') {
        // Give the sibling directory time to reject its symlink and set the stop token.
        await new Promise(resolve => setTimeout(resolve, 75));
        expect(settled).toBe(false);
      }
      releaseGate();
      expect(await fetch).toMatchObject({ exitCode: 0 });
      expect(copyCount).toBeLessThanOrEqual(4);
      expect(fixture.remoteCalls.some(args => args.includes('bundle'))).toBe(true);
    } finally {
      releaseGate();
      copy.mockRestore();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

function objectCount(stdout: string): number {
  const values = Object.fromEntries(
    stdout
      .trim()
      .split('\n')
      .map(line => line.split(': '))
  );
  // A loose object that is also stored in a pack is reported by both counts;
  // subtract the redundant loose copies so only unique stored objects remain.
  return Number(values.count) + Number(values['in-pack']) - Number(values['prune-packable'] ?? 0);
}

it('counts each stored object once when loose and packed copies coexist', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-network-git-objects-'));
  try {
    const fixture = await createFetchFixture(root, 2);
    await gitOutput(fixture.checkout, ['repack', '-a'], fixture.env);
    const counted = await gitOutput(fixture.checkout, ['count-objects', '-v'], fixture.env);
    const uniqueObjects = (
      await gitOutput(fixture.checkout, ['rev-list', '--objects', '--all'], fixture.env)
    )
      .split('\n')
      .filter(Boolean).length;
    expect(objectCount(counted)).toBe(uniqueObjects);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('disables automatic maintenance during the isolated fetch', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-network-git-maintenance-'));
  try {
    const fixture = await createFetchFixture(root, 2);
    const remoteCalls: string[][] = [];
    const input = isolatedFetchInput(
      fixture,
      async args => {
        remoteCalls.push(args);
      },
      []
    );
    expect(await fetchIsolatedWorkspace(input, undefined)).toMatchObject({ exitCode: 0 });
    const fetchCall = remoteCalls.find(args => args.includes('fetch'));
    expect(fetchCall).toBeDefined();
    const configIndex = fetchCall!.findIndex(
      (arg, index) => arg === '-c' && fetchCall![index + 1] === 'maintenance.auto=false'
    );
    expect(configIndex).toBeGreaterThanOrEqual(0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'linux' || process.getuid?.() !== 0)(
  'fetches protected refs and resolves the default branch without exposing the credential',
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-network-git-test-'));
    const privateHome = path.join(root, 'private-home');
    const credential = path.join(privateHome, 'credential');
    const source = path.join(root, 'source');
    const checkout = path.join(root, 'checkout');
    const workload = { uid: 10001, gid: 10001, user: 'fixture', home: path.join(root, 'workload') };
    const fixturePassword = 'fixture-password';
    const authorization = 'Basic ' + Buffer.from(`fixture:${fixturePassword}`).toString('base64');
    const run = async (directory: string, args: string[]) => {
      const result = await git(args, { cwd: directory });
      if (result.exitCode !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    };
    let authenticatedRequests = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        if (request.headers.get('authorization') !== authorization) {
          return new Response(null, {
            status: 401,
            headers: { 'WWW-Authenticate': 'Basic realm="fixture"' },
          });
        }
        authenticatedRequests++;
        const file = Bun.file(path.join(source, '.git', new URL(request.url).pathname));
        return (await file.exists()) ? new Response(file) : new Response(null, { status: 404 });
      },
    });
    try {
      await fs.chmod(root, 0o755);
      await fs.mkdir(privateHome, { mode: 0o700 });
      await fs.writeFile(credential, fixturePassword);
      await fs.mkdir(source);
      await fs.mkdir(checkout);
      await run(source, ['init', '-b', 'main']);
      await run(source, [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'fixture',
      ]);
      await run(source, ['branch', 'base']);
      await run(source, ['update-server-info']);
      const revision = await run(source, ['rev-parse', 'HEAD']);
      await run(checkout, ['init', '-b', 'local']);
      const remoteUrl = server.url.href;
      await run(checkout, ['remote', 'add', 'origin', remoteUrl]);
      await handOverWorkspace(workload, checkout);
      const options = { cwd: checkout, inheritEnv: false };
      const input = {
        remoteUrl,
        remoteConfig: [],
        remoteEnv: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: privateHome,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'credential.helper',
          GIT_CONFIG_VALUE_0:
            '!f() { printf "username=fixture\\npassword="; cat "$HOME/credential"; printf "\\n"; }; f',
          GIT_TERMINAL_PROMPT: '0',
        },
        options,
        workloadGid: workload.gid,
        runRemote: git,
        runLocal: (args: string[]) => runWorkloadGit(workload, process.env.PATH, args, options),
      };
      const denied = await runWorkloadGit(workload, process.env.PATH, ['fetch', 'origin'], options);
      expect(denied.exitCode).not.toBe(0);
      const targeted = await fetchIsolatedWorkspace(input, 'base');
      expect(targeted).toMatchObject({ exitCode: 0 });
      expect((await input.runLocal(['rev-parse', 'refs/remotes/origin/base'])).stdout.trim()).toBe(
        revision
      );
      expect((await fetchIsolatedWorkspace(input, undefined)).exitCode).toBe(0);
      expect((await setIsolatedWorkspaceHead(input)).exitCode).toBe(0);
      expect((await input.runLocal(['rev-parse', 'refs/remotes/origin/HEAD'])).stdout.trim()).toBe(
        revision
      );
      expect(authenticatedRequests).toBeGreaterThan(0);
      expect((await input.runLocal(['config', '--get', 'credential.helper'])).exitCode).not.toBe(0);
      expect((await input.runLocal(['config', '--get', 'remote.origin.url'])).stdout.trim()).toBe(
        remoteUrl
      );
    } finally {
      await server.stop(true);
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);

it('negotiates incremental isolated fetches without creating a bundle', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-network-git-incremental-'));
  try {
    const fixture = await createFetchFixture(root, 16);
    const localCommits = (
      await gitOutput(fixture.checkout, ['rev-list', 'HEAD'], fixture.env)
    ).split('\n');
    for (let index = 0; index < 12; index++) {
      await gitOutput(
        fixture.checkout,
        ['update-ref', `refs/heads/tip-${index}`, localCommits[index]],
        fixture.env
      );
    }
    const newRevision = await advanceFetchFixture(fixture);
    const expectedObjects = (
      await gitOutput(
        fixture.source,
        ['rev-list', '--objects', newRevision, '--not', fixture.oldRevision],
        fixture.env
      )
    )
      .split('\n')
      .filter(Boolean).length;
    const allObjects = (
      await gitOutput(fixture.source, ['rev-list', '--objects', newRevision], fixture.env)
    )
      .split('\n')
      .filter(Boolean).length;
    expect(expectedObjects).toBeLessThan(allObjects / 2);
    let bare: string | undefined;
    let fetchedObjects: number | undefined;
    const remoteCalls: string[][] = [];
    const localCalls: string[][] = [];
    const input = isolatedFetchInput(
      fixture,
      async (args, options, result) => {
        remoteCalls.push(args);
        if (result.exitCode !== 0) return;
        if (args.includes('fetch')) bare = options.cwd;
        if (args.includes('fetch') && bare !== undefined) {
          expect(await fs.stat(path.join(bare, 'FETCH_HEAD')).catch(() => null)).toBeNull();
          const packedRefs = await fs.readFile(path.join(bare, 'packed-refs'), 'utf8');
          const seedRefs = packedRefs
            .split('\n')
            .filter(line => line.includes(' refs/kilo/have/'))
            .map(line => line.split(' ')[1]);
          expect(seedRefs.length).toBe(12);
          expect(seedRefs).toEqual([...seedRefs].sort());
          const alternates = (
            await fs.readFile(path.join(bare, 'objects', 'info', 'alternates'), 'utf8')
          ).trim();
          expect(path.relative(fixture.checkout, alternates).startsWith('..')).toBe(true);
          const objectPath = path.join(
            fixture.oldRevision.slice(0, 2),
            fixture.oldRevision.slice(2)
          );
          const sourceStat = await fs.stat(
            path.join(fixture.checkout, '.git', 'objects', objectPath)
          );
          const snapshotStat = await fs.stat(path.join(alternates, objectPath));
          expect(snapshotStat.ino).not.toBe(sourceStat.ino);
          expect(snapshotStat.mode & 0o777).toBe(0o640);
          const counted = await git(['count-objects', '-v'], {
            cwd: bare,
            inheritEnv: false,
            env: fixture.env,
          });
          if (counted.exitCode !== 0) throw new Error(counted.stderr);
          fetchedObjects = objectCount(counted.stdout);
        }
      },
      localCalls
    );
    expect(await fetchIsolatedWorkspace(input, undefined)).toMatchObject({ exitCode: 0 });
    expect(fetchedObjects).toBe(expectedObjects);
    expect(
      await gitOutput(fixture.checkout, ['rev-parse', 'refs/remotes/origin/main'], fixture.env)
    ).toBe(newRevision);
    expect([...remoteCalls, ...localCalls].some(args => args.includes('bundle'))).toBe(false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('reports progress over a pipe for an isolated provider head fetch', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-review-progress-'));
  try {
    const fixture = await createFetchFixture(root, 2, false, true);
    const { source, checkout, env } = fixture;
    const head = await advanceFetchFixture(fixture);
    await gitOutput(source, ['update-ref', 'refs/pull/42/head', head], env);
    let remoteProgress = '';
    const input = isolatedFetchInput(
      fixture,
      async (args, _options, result) => {
        if (args.includes('fetch')) remoteProgress = result.stderr;
      },
      []
    );
    const result = await fetchIsolatedWorkspace(
      {
        ...input,
        options: { ...input.options, inactivityTimeoutMs: 120_000, onOutput: () => {} },
      },
      'refs/pull/42/head'
    );
    expect(result.exitCode).toBe(0);
    expect(await gitOutput(checkout, ['rev-parse', 'FETCH_HEAD'], env)).toBe(head);
    expect(remoteProgress).toMatch(/(?:Counting|Receiving) objects:\s+\d+%/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(REVIEW_HISTORY_STEPS)(
  'preserves both tips on an isolated review retry with %s',
  async reviewHistoryStep => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-review-deepen-'));
    try {
      const fixture = await createFetchFixture(root, 4, true, true);
      const { source, checkout, env, oldRevision } = fixture;
      const local = (...args: string[]) => gitOutput(checkout, args, env);
      const head = await advanceFetchFixture(fixture);
      await gitOutput(source, ['update-ref', 'refs/pull/42/head', head], env);
      await local('fetch', '--no-tags', 'origin', 'refs/pull/42/head');
      expect(await local('rev-list', '--count', 'origin/main')).toBe('1');
      const localCalls: string[][] = [];
      const input = isolatedFetchInput(fixture, async () => {}, localCalls);
      const result = await fetchIsolatedWorkspace(
        { ...input, reviewHistoryStep },
        'refs/heads/main'
      );
      expect(result.exitCode).toBe(0);
      expect(await local('rev-list', '--count', 'origin/main')).toBe('4');
      expect(await local('rev-parse', 'FETCH_HEAD')).toBe(head);
      expect(await local('rev-parse', 'origin/main')).toBe(oldRevision);
      expect(await local('remote')).toBe('origin');
      expect(localCalls.flat().join(' ')).not.toContain(input.remoteUrl);
      const historical = await gitOutput(source, ['rev-parse', 'HEAD:file-0.txt'], env);
      expect(
        (
          await git(['--no-lazy-fetch', 'cat-file', '-e', historical], {
            cwd: checkout,
            env,
            inheritEnv: false,
          })
        ).exitCode
      ).not.toBe(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);

it('expands an isolated blobless review without downloading unrelated or historical blobs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-review-expand-'));
  try {
    const fixture = await createFetchFixture(root, 2, false, true);
    const { source, checkout, env } = fixture;
    const seed = (...args: string[]) => gitOutput(source, args, env);
    await seed('checkout', '-b', 'review');
    const historical = await seed('rev-parse', 'HEAD:file-0.txt');
    await seed('rm', 'file-0.txt');
    const expectedHeadSha = await advanceFetchFixture(fixture);
    await seed('checkout', '-b', 'unrelated', 'main');
    await fs.writeFile(path.join(source, 'unrelated.txt'), 'unrelated content');
    await seed('add', '.');
    await seed(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      'commit',
      '-m',
      'unrelated'
    );
    const unrelated = await seed('rev-parse', 'HEAD:unrelated.txt');
    const checkMissingBlobs = async (cwd: string) => {
      for (const oid of [unrelated, historical]) {
        const check = await git(['--no-lazy-fetch', 'cat-file', '-e', oid], {
          cwd,
          env,
          inheritEnv: false,
        });
        expect(check.exitCode).not.toBe(0);
      }
    };
    const localCalls: string[][] = [];
    let checkedScratch = false;
    const input = isolatedFetchInput(
      fixture,
      async (args, options, result) => {
        if (!args.includes('fetch') || result.exitCode !== 0 || !options.cwd) return;
        await checkMissingBlobs(options.cwd);
        checkedScratch = true;
      },
      localCalls
    );
    const expanded = await fetchIsolatedWorkspace(
      { ...input, expectedHeadSha },
      REVIEW_ALL_HEADS_REFSPEC
    );
    expect(expanded.exitCode).toBe(0);
    expect(checkedScratch).toBe(true);
    await checkMissingBlobs(checkout);
    // Workload Git cannot redeem the wrapper credential. The verified tree
    // must be complete even if the origin is no longer accessible.
    await fs.rename(source, path.join(root, 'offline'));
    await gitOutput(checkout, ['--no-lazy-fetch', 'checkout', '--detach', expectedHeadSha], env);
    expect(await fs.readFile(path.join(checkout, 'remote.txt'), 'utf8')).toBe('remote\n');
    expect(await gitOutput(checkout, ['remote'], env)).toBe('origin');
    expect(localCalls.flat().join(' ')).not.toContain(input.remoteUrl);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('handles targeted fetches, pruning, and annotated tags', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-network-git-refs-'));
  try {
    const fixture = await createFetchFixture(root, 4);
    const baseRevision = fixture.oldRevision;
    await gitOutput(fixture.source, ['branch', 'base'], fixture.env);
    await gitOutput(
      fixture.source,
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        'tag',
        '-a',
        'v1',
        '-m',
        'v1',
        baseRevision,
      ],
      fixture.env
    );
    const newRevision = await advanceFetchFixture(fixture);
    await gitOutput(fixture.source, ['branch', 'obsolete'], fixture.env);
    const localCalls: string[][] = [];
    const input = isolatedFetchInput(fixture, async () => {}, localCalls);
    expect(await fetchIsolatedWorkspace(input, 'base')).toMatchObject({ exitCode: 0 });
    expect(
      await gitOutput(fixture.checkout, ['rev-parse', 'refs/remotes/origin/base'], fixture.env)
    ).toBe(baseRevision);
    expect(await gitOutput(fixture.checkout, ['rev-parse', 'FETCH_HEAD'], fixture.env)).toBe(
      baseRevision
    );
    expect(
      (await git(['rev-parse', '--verify', 'refs/tags/v1'], { cwd: fixture.checkout })).exitCode
    ).not.toBe(0);
    expect(
      localCalls.some(
        args => args.includes('fetch') && args.includes('--no-tags') && !args.includes('--prune')
      )
    ).toBe(true);
    expect(await fetchIsolatedWorkspace(input, undefined)).toMatchObject({ exitCode: 0 });
    expect(
      await gitOutput(fixture.checkout, ['rev-parse', 'refs/remotes/origin/main'], fixture.env)
    ).toBe(newRevision);
    expect(
      await gitOutput(fixture.checkout, ['rev-parse', 'refs/remotes/origin/obsolete'], fixture.env)
    ).toBe(newRevision);
    await gitOutput(fixture.source, ['branch', '-D', 'obsolete'], fixture.env);
    await gitOutput(
      fixture.source,
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        'tag',
        '-a',
        'v2',
        '-m',
        'v2',
        newRevision,
      ],
      fixture.env
    );
    expect(await fetchIsolatedWorkspace(input, undefined)).toMatchObject({ exitCode: 0 });
    expect(
      (
        await git(['rev-parse', '--verify', 'refs/remotes/origin/obsolete'], {
          cwd: fixture.checkout,
        })
      ).exitCode
    ).not.toBe(0);
    expect(await gitOutput(fixture.checkout, ['rev-parse', 'refs/tags/v2^{}'], fixture.env)).toBe(
      newRevision
    );
    expect(localCalls.some(args => args.includes('fetch') && args.includes('--prune'))).toBe(true);
    await gitOutput(fixture.source, ['branch', 'other-head'], fixture.env);
    await gitOutput(fixture.source, ['tag', '--no-sign', 'other-tag'], fixture.env);
    expect(await fetchIsolatedWorkspace(input, REVIEW_ALL_HEADS_REFSPEC)).toMatchObject({
      exitCode: 0,
    });
    expect(
      await gitOutput(
        fixture.checkout,
        ['rev-parse', 'refs/remotes/origin/other-head'],
        fixture.env
      )
    ).toBe(newRevision);
    expect(await gitOutput(fixture.checkout, ['tag', '--list', 'other-tag'], fixture.env)).toBe('');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

const fallbackCases = [
  {
    name: 'objects alternates',
    mutate: async (checkout: string) => {
      await fs.writeFile(
        path.join(checkout, '.git', 'objects', 'info', 'alternates'),
        path.join(checkout, '.git', 'objects') + '\n'
      );
    },
  },
  {
    name: 'a promisor packfile',
    mutate: async (checkout: string) => {
      await fs.writeFile(path.join(checkout, '.git', 'objects', 'pack', 'fixture.promisor'), '');
    },
  },
  {
    name: 'a symlinked pack directory',
    mutate: async (checkout: string) => {
      const pack = path.join(checkout, '.git', 'objects', 'pack');
      const target = path.join(checkout, '.git', 'objects', 'pack-real');
      await fs.rename(pack, target);
      await fs.symlink(target, pack);
    },
  },
  {
    name: 'a symlinked pack entry',
    mutate: async (checkout: string) => {
      await fs.symlink(
        path.join(checkout, 'untrusted'),
        path.join(checkout, '.git', 'objects', 'pack', 'fixture.pack')
      );
    },
  },
  {
    name: 'a symlinked loose object',
    mutate: async (checkout: string) => {
      const fanout = path.join(checkout, '.git', 'objects', 'ab');
      await fs.mkdir(fanout, { recursive: true });
      await fs.symlink(path.join(checkout, 'untrusted'), path.join(fanout, 'c'.repeat(38)));
    },
  },
  {
    name: 'an HTTP alternates file',
    mutate: async (checkout: string) => {
      await fs.writeFile(
        path.join(checkout, '.git', 'objects', 'info', 'http-alternates'),
        'https://example.test/objects\n'
      );
    },
  },
  {
    name: 'an oversized objects info directory',
    mutate: async (checkout: string) => {
      const info = path.join(checkout, '.git', 'objects', 'info');
      const batchSize = 128;
      for (let start = 0; start <= 10_000; start += batchSize) {
        await Promise.all(
          Array.from({ length: Math.min(batchSize, 10_001 - start) }, (_, offset) =>
            fs.writeFile(path.join(info, `entry-${start + offset}`), '')
          )
        );
      }
    },
  },
  { name: 'a shallow clone', shallow: true, mutate: async () => {} },
] satisfies {
  name: string;
  shallow?: boolean;
  mutate: (checkout: string) => Promise<void>;
}[];

for (const scenario of fallbackCases) {
  it(`falls back to a full fetch when the checkout has ${scenario.name}`, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-network-git-fallback-'));
    try {
      const fixture = await createFetchFixture(root, 6, scenario.shallow === true);
      await scenario.mutate(fixture.checkout);
      const newRevision = await advanceFetchFixture(fixture);
      const allObjects = (
        await gitOutput(fixture.source, ['rev-list', '--objects', newRevision], fixture.env)
      )
        .split('\n')
        .filter(Boolean).length;
      let bare: string | undefined;
      let fetchedObjects: number | undefined;
      const input = isolatedFetchInput(
        fixture,
        async (args, options, result) => {
          if (result.exitCode !== 0) return;
          if (args.includes('fetch')) bare = options.cwd;
          if (args.includes('fetch') && bare !== undefined) {
            const counted = await git(['count-objects', '-v'], {
              cwd: bare,
              inheritEnv: false,
              env: fixture.env,
            });
            if (counted.exitCode !== 0) throw new Error(counted.stderr);
            fetchedObjects = objectCount(counted.stdout);
          }
        },
        []
      );
      expect(await fetchIsolatedWorkspace(input, undefined)).toMatchObject({ exitCode: 0 });
      expect(fetchedObjects).toBe(allObjects);
      expect(
        await gitOutput(fixture.checkout, ['rev-parse', 'refs/remotes/origin/main'], fixture.env)
      ).toBe(newRevision);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 20_000);
}

it('delivers missing partial-clone objects on the fallback fetch', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-network-git-partial-'));
  try {
    const fixture = await createFetchFixture(root, 6, false, true);
    const oldBlob = await gitOutput(
      fixture.source,
      ['rev-parse', `${fixture.oldRevision}:file-0.txt`],
      fixture.env
    );
    const missingBefore = await gitOutput(
      fixture.checkout,
      ['rev-list', '--objects', '--all', '--missing=print'],
      fixture.env
    );
    expect(missingBefore).toContain(`?${oldBlob}`);
    const newRevision = await advanceFetchFixture(fixture);
    const newBlob = await gitOutput(
      fixture.source,
      ['rev-parse', `${newRevision}:remote.txt`],
      fixture.env
    );
    const input = isolatedFetchInput(fixture, async () => {}, []);
    expect(await fetchIsolatedWorkspace(input, undefined)).toMatchObject({ exitCode: 0 });
    const offlineSource = `${fixture.source}-offline`;
    await fs.rename(fixture.source, offlineSource);
    for (const object of [oldBlob, newBlob]) {
      const present = await git(['cat-file', '-e', object], {
        cwd: fixture.checkout,
        inheritEnv: false,
        env: fixture.env,
      });
      expect(present.exitCode).toBe(0);
    }
    expect(
      await gitOutput(fixture.checkout, ['rev-parse', 'refs/remotes/origin/main'], fixture.env)
    ).toBe(newRevision);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
