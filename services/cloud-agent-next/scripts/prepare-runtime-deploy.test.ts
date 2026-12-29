import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  main,
  prepareRuntimeDeployment,
  resolveRuntimeSourceShaForDeploy,
  RUNTIME_HANDOFF_WAIT_MS,
  waitForRuntimeHandoff,
  waitForRuntimePublication,
} from './prepare-runtime-deploy.js';
import { runtimeHandoffKey } from './runtime-handoff.js';
import {
  probePublication,
  publicationFailure,
  publicationRunTitle,
} from './runtime-publication-runs.js';
import type { ArtifactObjectStore } from '../src/sandbox-control/runtime-artifact-keys.js';

const { lookup } = vi.hoisted(() => ({
  lookup: vi.fn<ArtifactObjectStore['getBytes']>(async () => {
    throw new Error('Unexpected publication lookup');
  }),
}));
vi.mock('./runtime-publish-store.js', () => ({
  remoteArtifactStore: () => ({ getBytes: lookup }),
}));
const temporary: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  lookup.mockClear();
  for (const root of temporary.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
async function checkout(config: string, recipe?: string, mode = 'downloaded') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-deploy-preflight-'));
  temporary.push(root);
  await fs.writeFile(path.join(root, 'wrangler.jsonc'), config);
  await fs.writeFile(
    path.join(root, 'runtime-targets.json'),
    JSON.stringify({
      default: { mode, image: 'runtime-free' },
      targets: {},
    })
  );
  if (recipe !== undefined)
    await fs.writeFile(path.join(root, 'Dockerfile.containers.runtime-free'), recipe);
  const git = (args: string[]) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (result.status !== 0) throw new Error('Test checkout setup failed');
    return result.stdout.trim();
  };
  git(['init', '--quiet']);
  git([
    'add',
    'wrangler.jsonc',
    'runtime-targets.json',
    ...(recipe === undefined ? [] : ['Dockerfile.containers.runtime-free']),
  ]);
  git([
    '-c',
    'user.name=Runtime Test',
    '-c',
    'user.email=runtime@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'fixture',
  ]);
  vi.stubEnv('RUNTIME_R2_ACCOUNT_ID', 'c'.repeat(32));
  vi.stubEnv('RUNTIME_R2_BUCKET', 'runtime-test');
  vi.stubEnv('RUNTIME_R2_ACCESS_KEY_ID', 'fixture-key');
  vi.stubEnv('RUNTIME_R2_SECRET_ACCESS_KEY', 'fixture-secret');
  vi.stubEnv('GITHUB_OUTPUT', '');
  return { root, sha: git(['rev-parse', 'HEAD']) };
}
const config = () =>
  JSON.stringify({
    vars: {},
    r2_buckets: [{ binding: 'RUNTIME_RELEASE_BUCKET', bucket_name: 'runtime-test' }],
    containers: [
      {
        class_name: 'SandboxContainers',
        images: { 'runtime-free': { dockerfile: './Dockerfile.containers.runtime-free' } },
      },
    ],
  });
describe('runtime source SHA for manual invocations', () => {
  it('prefers an explicit RUNTIME_SOURCE_SHA', () => {
    vi.stubEnv('RUNTIME_SOURCE_SHA', 'e'.repeat(40));
    expect(resolveRuntimeSourceShaForDeploy('d'.repeat(40), '/nonexistent')).toBe('e'.repeat(40));
  });

  it('auto-resolves the runtime source SHA from git history when unset', async () => {
    const f = await checkout(config(), 'FROM debian:trixie-slim\n');
    vi.stubEnv('RUNTIME_SOURCE_SHA', '');
    const git = (...args: string[]) => {
      const result = spawnSync('git', ['-C', f.root, ...args], { encoding: 'utf8' });
      if (result.status !== 0) throw new Error('git failed');
      return result.stdout.trim();
    };
    await fs.mkdir(path.join(f.root, 'services/cloud-agent-next/scripts'), { recursive: true });
    await fs.writeFile(
      path.join(f.root, 'services/cloud-agent-next/scripts/probe.ts'),
      'export const probe = 1;\n'
    );
    git('add', '-A');
    git(
      '-c',
      'user.name=Runtime Test',
      '-c',
      'user.email=runtime@example.invalid',
      'commit',
      '-q',
      '-m',
      'runtime input'
    );
    const runtimeSha = git('rev-parse', 'HEAD');
    await fs.writeFile(path.join(f.root, 'README.md'), 'docs\n');
    git('add', '-A');
    git(
      '-c',
      'user.name=Runtime Test',
      '-c',
      'user.email=runtime@example.invalid',
      'commit',
      '-q',
      '-m',
      'docs'
    );
    const head = git('rev-parse', 'HEAD');
    expect(resolveRuntimeSourceShaForDeploy(head, f.root)).toBe(runtimeSha);
  });

  it('falls back to the source SHA when git history is unavailable', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-source-no-git-'));
    temporary.push(root);
    vi.stubEnv('RUNTIME_SOURCE_SHA', '');
    const source = 'd'.repeat(40);
    expect(resolveRuntimeSourceShaForDeploy(source, root)).toBe(source);
  });

  it('falls back to the source SHA from a shallow checkout', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-source-shallow-'));
    temporary.push(root);
    const origin = path.join(root, 'origin');
    await fs.mkdir(origin);
    const run = (cwd: string, ...args: string[]) => {
      const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
      if (result.status !== 0) throw new Error('git failed');
      return result.stdout.trim();
    };
    run(origin, 'init', '-q');
    await fs.writeFile(path.join(origin, 'README.md'), 'docs\n');
    run(origin, 'add', '-A');
    run(
      origin,
      '-c',
      'user.name=Runtime Test',
      '-c',
      'user.email=runtime@example.invalid',
      'commit',
      '-q',
      '-m',
      'init'
    );
    const clone = path.join(root, 'clone');
    const cloned = spawnSync('git', ['clone', '-q', '--depth=1', `file://${origin}`, clone], {
      encoding: 'utf8',
    });
    if (cloned.status !== 0) throw new Error('git clone failed');
    const head = run(clone, 'rev-parse', 'HEAD');
    vi.stubEnv('RUNTIME_SOURCE_SHA', '');
    expect(resolveRuntimeSourceShaForDeploy(head, clone)).toBe(head);
  });
});

for (const recipe of [undefined, 'FROM debian:trixie-slim\nCOPY undeclared /tmp/file\n'])
  it(`rejects ${recipe === undefined ? 'missing' : 'undeclared'} base inputs before publication lookup`, async () => {
    const f = await checkout(config(), recipe);
    await expect(main(['production', f.sha], f.root)).rejects.toThrow(
      recipe === undefined ? 'ENOENT' : 'Declare and hash'
    );
    expect(lookup).not.toHaveBeenCalled();
    await expect(
      fs.stat(path.join(f.root, 'wrangler.runtime-generated.json'))
    ).rejects.toHaveProperty('code', 'ENOENT');
  });
it('rejects malformed JSONC before writing a deploy configuration', async () => {
  const f = await checkout(config().slice(0, -1), undefined, 'preinstalled');
  await expect(main(['production', f.sha], f.root)).rejects.toThrow('Invalid wrangler.jsonc');
  expect(lookup).not.toHaveBeenCalled();
  await expect(
    fs.stat(path.join(f.root, 'wrangler.runtime-generated.json'))
  ).rejects.toHaveProperty('code', 'ENOENT');
});
describe('exact-SHA handoff wait', () => {
  const sha = 'e'.repeat(40);
  const handoffStore = (reads: Array<Uint8Array | null>) => {
    const getBytes = vi.fn(async () => (reads.length > 1 ? reads.shift() : reads[0]) ?? null);
    return { getBytes, putIfAbsent: vi.fn() } satisfies ArtifactObjectStore;
  };
  const publicationRun = (targetSha: string, status: string, conclusion: string | null) => ({
    display_title: publicationRunTitle(targetSha),
    head_branch: 'main',
    status,
    conclusion,
    html_url: 'https://example.invalid/run-' + targetSha,
  });
  const pairProbe =
    (sourceSha: string, runtimeSha: string, request: typeof fetch) =>
    (waitedMs: number, signal: AbortSignal) =>
      probePublication(sourceSha, runtimeSha, 'Kilo-Org/cloud', 'token', waitedMs, request, signal);

  it('fails on the first probe once the publication can no longer produce a handoff', async () => {
    const store = handoffStore([null]);
    const probe = vi.fn(async () => 'Runtime publication finished without a handoff');
    await expect(waitForRuntimeHandoff(store, sha, probe)).rejects.toThrow(
      'Runtime publication finished without a handoff'
    );
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('accepts a handoff written just before the publication run completed', async () => {
    const store = handoffStore([null, new Uint8Array([1])]);
    await expect(
      waitForRuntimeHandoff(store, sha, async () => 'finished without a handoff')
    ).resolves.toBeUndefined();
  });

  it('uses a durable R2 handoff even when recent Actions runs do not cover the old SHA', async () => {
    const store = handoffStore([new Uint8Array([1])]);
    const probe = vi.fn(async () => 'No runtime publication run for the SHA started in time');
    await expect(waitForRuntimeHandoff(store, sha, probe)).resolves.toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it('waits on the batch tip publication while an intermediate runtime commit has no CI run', async () => {
    vi.useFakeTimers();
    const sourceSha = 'f'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const deadline = Date.now() + RUNTIME_HANDOFF_WAIT_MS;
    const publishedAt = Date.now() + 30_000;
    const probe = vi.fn(async elapsed =>
      publicationFailure(
        sourceSha,
        [
          {
            display_title: publicationRunTitle(sourceSha),
            head_branch: 'main',
            status: elapsed < 30_000 ? 'in_progress' : 'completed',
            conclusion: elapsed < 30_000 ? null : 'success',
            html_url: 'https://example.invalid/batch-tip-run',
          },
        ],
        [],
        elapsed
      )
    );
    const store = {
      getBytes: vi.fn(async () => (Date.now() >= publishedAt ? new Uint8Array([1]) : null)),
      putIfAbsent: vi.fn(),
    } satisfies ArtifactObjectStore;
    const wait = waitForRuntimePublication(sourceSha, deadline, probe).then(() =>
      waitForRuntimeHandoff(store, runtimeSha, probe, deadline)
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(wait).resolves.toBeUndefined();
    expect(probe).toHaveBeenLastCalledWith(30_000, expect.any(AbortSignal));
    expect(store.getBytes).toHaveBeenCalledWith(runtimeHandoffKey(runtimeSha));
  });

  it('returns immediately when SOURCE_SHA publication skipped and the runtime handoff is in R2', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const sourceSha = 'f'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const deadline = start + RUNTIME_HANDOFF_WAIT_MS;
    const request = vi.fn(async (input: string) => {
      if (input.includes('status=in_progress') || input.includes('status=queued'))
        return Response.json({ workflow_runs: [] });
      return Response.json({ workflow_runs: [publicationRun(sourceSha, 'completed', 'success')] });
    }) as unknown as typeof fetch;
    const probe = vi.fn(pairProbe(sourceSha, runtimeSha, request));
    const store = {
      getBytes: vi.fn(async () => new Uint8Array([1])),
      putIfAbsent: vi.fn(),
    } satisfies ArtifactObjectStore;
    const wait = waitForRuntimePublication(sourceSha, deadline, probe).then(() =>
      waitForRuntimeHandoff(store, runtimeSha, probe, deadline)
    );
    await expect(wait).resolves.toBeUndefined();
    expect(Date.now()).toBe(start);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(store.getBytes).toHaveBeenCalledWith(runtimeHandoffKey(runtimeSha));
  });

  it('waits for an active runtime source publication when SOURCE_SHA publication skipped needed=false', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const completesAt = start + 30_000;
    const sourceSha = 'f'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const deadline = start + RUNTIME_HANDOFF_WAIT_MS;
    const request = vi.fn(async (input: string) => {
      if (input.includes('status=in_progress') || input.includes('status=queued')) {
        return Response.json({
          workflow_runs:
            input.includes('status=in_progress') && Date.now() < completesAt
              ? [publicationRun(runtimeSha, 'in_progress', null)]
              : [],
        });
      }
      return Response.json({
        workflow_runs: [
          publicationRun(sourceSha, 'completed', 'success'),
          publicationRun(runtimeSha, 'completed', 'success'),
        ],
      });
    }) as unknown as typeof fetch;
    const probe = vi.fn(pairProbe(sourceSha, runtimeSha, request));
    const store = {
      getBytes: vi.fn(async () => (Date.now() >= completesAt ? new Uint8Array([1]) : null)),
      putIfAbsent: vi.fn(),
    } satisfies ArtifactObjectStore;
    const wait = waitForRuntimePublication(sourceSha, deadline, probe).then(() =>
      waitForRuntimeHandoff(store, runtimeSha, probe, deadline)
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(wait).resolves.toBeUndefined();
    expect(Date.now()).toBe(completesAt);
    expect(store.getBytes).toHaveBeenCalledWith(runtimeHandoffKey(runtimeSha));
  });

  it('fails cleanly when both publications are terminal and the runtime handoff is missing', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const sourceSha = 'f'.repeat(40);
    const runtimeSha = 'd'.repeat(40);
    const deadline = start + RUNTIME_HANDOFF_WAIT_MS;
    const request = vi.fn(async (input: string) => {
      if (input.includes('status=in_progress') || input.includes('status=queued'))
        return Response.json({ workflow_runs: [] });
      return Response.json({ workflow_runs: [publicationRun(sourceSha, 'completed', 'success')] });
    }) as unknown as typeof fetch;
    const probe = vi.fn(pairProbe(sourceSha, runtimeSha, request));
    const store = {
      getBytes: vi.fn(async () => null),
      putIfAbsent: vi.fn(),
    } satisfies ArtifactObjectStore;
    const wait = waitForRuntimePublication(sourceSha, deadline, probe).then(() =>
      waitForRuntimeHandoff(store, runtimeSha, probe, deadline)
    );
    await expect(wait).rejects.toThrow(
      `Runtime publication for ${sourceSha} finished without a handoff`
    );
    expect(Date.now()).toBe(start);
  });

  it('probes the deployed source SHA publication while loading the runtime source handoff', async () => {
    const f = await checkout(config(), 'FROM debian:trixie-slim\n');
    const runtimeSha = 'd'.repeat(40);
    vi.stubEnv('RUNTIME_SOURCE_SHA', runtimeSha);
    vi.stubEnv('RUNTIME_R2_SESSION_TOKEN', 'fixture-session-token');
    vi.stubEnv('GITHUB_TOKEN', 'fixture-token');
    vi.stubEnv('GITHUB_REPOSITORY', 'Kilo-Org/cloud');
    const requests: string[] = [];
    const run = (sha: string) => ({
      display_title: publicationRunTitle(sha),
      head_branch: 'main',
      status: 'completed',
      conclusion: 'success',
      html_url: 'https://example.invalid/run-' + sha,
    });
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      requests.push(url);
      if (url.includes('status=in_progress') || url.includes('status=queued'))
        return Response.json({ workflow_runs: [] });
      return Response.json({ workflow_runs: [run(f.sha), run(runtimeSha)] });
    });
    await lookup.withImplementation(
      async () => null,
      async () => {
        const error = await main(['production', f.sha], f.root).then(
          () => new Error('unexpected success'),
          (caught: unknown) => caught
        );
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(f.sha);
        expect((error as Error).message).not.toContain(runtimeSha);
        expect(lookup).toHaveBeenCalledWith(runtimeHandoffKey(runtimeSha));
      }
    );
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every(url => !url.includes(runtimeSha))).toBe(true);
  });

  it('loads the handoff keyed by the runtime source SHA while keeping the source SHA for deploy', async () => {
    const runtimeSha = 'd'.repeat(40);
    const store = {
      getBytes: vi.fn(async () => null),
      putIfAbsent: vi.fn(),
    } satisfies ArtifactObjectStore;
    await expect(
      prepareRuntimeDeployment({
        config: {
          r2_buckets: [{ binding: 'RUNTIME_RELEASE_BUCKET', bucket_name: 'runtime-test' }],
          vars: {},
          containers: [
            {
              class_name: 'SandboxContainers',
              scheduling_policy: 'durable_object',
              images: { 'runtime-free': { dockerfile: './Dockerfile.containers.runtime-free' } },
            },
          ],
        },
        startup: { mode: 'downloaded', image: 'runtime-free' },
        environment: 'production',
        sourceSha: sha,
        runtimeSourceSha: runtimeSha,
        bucket: 'runtime-test',
        accountId: 'c'.repeat(32),
        baseInputId: 'b'.repeat(64),
        store,
        verifyBase: () => {},
      })
    ).rejects.toThrow('Exact-SHA runtime handoff is missing');
    expect(store.getBytes).toHaveBeenCalledWith(runtimeHandoffKey(runtimeSha));
  });

  it('keeps polling while the publication is still running', async () => {
    vi.useFakeTimers();
    const store = handoffStore([null, null, null, new Uint8Array([1])]);
    const probe = vi.fn(async () => null);
    const wait = waitForRuntimeHandoff(store, sha, probe);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(wait).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('still bounds the wait when publication status is unavailable', async () => {
    vi.useFakeTimers();
    const wait = waitForRuntimeHandoff(handoffStore([null]), sha);
    const rejection = expect(wait).rejects.toThrow('did not complete before the handoff deadline');
    await vi.advanceTimersByTimeAsync(RUNTIME_HANDOFF_WAIT_MS);
    await rejection;
  });

  it('waits past the old deadline while the pinned publisher is queued then running', async () => {
    vi.useFakeTimers();
    const deadline = Date.now() + RUNTIME_HANDOFF_WAIT_MS;
    const settled = 62 * 60_000;
    const probe = vi.fn(async (elapsed: number) =>
      publicationFailure(
        sha,
        [
          {
            display_title: publicationRunTitle(sha),
            head_branch: 'main',
            status:
              elapsed < 31 * 60_000 ? 'queued' : elapsed < settled ? 'in_progress' : 'completed',
            conclusion: elapsed < settled ? null : 'success',
            html_url: 'https://example.invalid/fixture-run',
          },
        ],
        [],
        elapsed
      )
    );
    const wait = waitForRuntimePublication(sha, deadline, probe);
    await Promise.all([
      expect(wait).resolves.toBeUndefined(),
      vi.advanceTimersByTimeAsync(settled),
    ]);
    expect(probe).toHaveBeenLastCalledWith(settled, expect.any(AbortSignal));
    const store = handoffStore([null, new Uint8Array([1])]);
    await expect(
      waitForRuntimeHandoff(store, sha, async () => 'publication completed', deadline)
    ).resolves.toBeUndefined();
  });

  it('finds a handoff written at minute 67 after an active publisher reaches the pre-mint cutoff', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const deadline = started + RUNTIME_HANDOFF_WAIT_MS;
    const store = {
      getBytes: vi.fn(async () =>
        Date.now() < started + 67 * 60_000 ? null : new Uint8Array([1])
      ),
      putIfAbsent: vi.fn(),
    } satisfies ArtifactObjectStore;
    const probe = vi.fn(async () => null);
    const wait = waitForRuntimePublication(sha, deadline, probe).then(() =>
      waitForRuntimeHandoff(store, sha, probe, deadline)
    );
    const success = expect(wait).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(65 * 60_000);
    expect(store.getBytes).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await success;
    expect(Date.now() - started).toBe(67 * 60_000);
  });

  it('aborts a stalled pre-mint probe without failing the deployment', async () => {
    vi.useFakeTimers();
    const deadline = Date.now() + RUNTIME_HANDOFF_WAIT_MS;
    let probeSignal: AbortSignal | undefined;
    const wait = waitForRuntimePublication(sha, deadline, (_elapsed, signal) => {
      probeSignal = signal;
      return Promise.withResolvers<null>().promise;
    });
    await vi.advanceTimersByTimeAsync(65 * 60_000);
    await expect(wait).resolves.toBeUndefined();
    expect(probeSignal?.aborted).toBe(true);
  });

  it('advances immediately to the R2 check on a cancelled publisher and keeps its hint', async () => {
    const failure = `cancelled. Re-run publication with: gh workflow run cloud-agent-runtime-publish.yml --ref main -f source_sha=${sha}`;
    const probe = vi.fn(async () => failure);
    const deadline = Date.now() + RUNTIME_HANDOFF_WAIT_MS;
    await waitForRuntimePublication(sha, deadline, probe);
    expect(probe).toHaveBeenCalledTimes(1);
    await expect(waitForRuntimeHandoff(handoffStore([null]), sha, probe, deadline)).rejects.toThrow(
      failure
    );
  });

  it('stops R2 polling at 40 minutes when the credentials are temporary', async () => {
    const f = await checkout(config(), 'FROM debian:trixie-slim\n');
    vi.stubEnv('RUNTIME_R2_SESSION_TOKEN', 'fixture-session-token');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.useFakeTimers();
    const firstRead = Promise.withResolvers<void>();
    await lookup.withImplementation(
      async () => {
        firstRead.resolve();
        return null;
      },
      async () => {
        const wait = main(['production', f.sha], f.root);
        const failure = expect(wait).rejects.toThrow(
          'did not complete before the handoff deadline'
        );
        await firstRead.promise;
        await vi.advanceTimersByTimeAsync(40 * 60_000);
        await failure;
      }
    );
  });
});
it('accepts JSONC comments and trailing commas but rejects preinstalled configuration', async () => {
  const f = await checkout(
    config().slice(0, -1) + ', // supported JSONC\n}',
    undefined,
    'preinstalled'
  );
  await expect(main(['production', f.sha], f.root)).rejects.toMatchObject({
    issues: [
      expect.objectContaining({
        code: 'invalid_value',
        path: ['default', 'mode'],
        values: ['downloaded'],
      }),
    ],
  });
  expect(lookup).not.toHaveBeenCalled();
});
