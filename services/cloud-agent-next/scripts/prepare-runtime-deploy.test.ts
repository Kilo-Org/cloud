import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  main,
  prepareRuntimeDeployment,
  RUNTIME_HANDOFF_WAIT_MS,
  waitForRuntimeHandoff,
  waitForRuntimePublication,
} from './prepare-runtime-deploy.js';
import { publicationFailure, publicationRunTitle } from './runtime-publication-runs.js';
import type { ArtifactObjectStore } from '../src/sandbox-control/runtime-artifact-keys.js';
import { fixtureRuntime } from '../test/runtime-installer/fixtures.js';
import { publishRuntimeRelease, sha256 } from './publish-runtime.js';
import {
  RUNTIME_BASE_ABI,
  serializeRuntimeRelease,
  type RuntimeReleaseDescriptor,
} from '../src/sandbox-control/runtime-release.js';
import { runtimeHandoffKey } from './runtime-handoff.js';
import { RUNTIME_BASE_PLATFORM } from './runtime-base.js';
import type { RuntimeTargetStartup } from './runtime-target.js';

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
describe('runtime deployment contracts', () => {
  const accountId = 'c'.repeat(32);
  const base = {
    format: 1 as const,
    inputId: 'f'.repeat(64),
    platform: RUNTIME_BASE_PLATFORM,
    abi: RUNTIME_BASE_ABI,
    image: `registry.cloudflare.com/${accountId}/kilo-runtime-base@sha256:${'a'.repeat(64)}`,
  };
  type Seeded = {
    store: ArtifactObjectStore;
    v1: { sha: string; descriptor: RuntimeReleaseDescriptor };
    v2: { sha: string; descriptor: RuntimeReleaseDescriptor };
  };
  async function seeded(): Promise<Seeded> {
    const objects = new Map<string, Uint8Array>();
    const store: ArtifactObjectStore = {
      async putIfAbsent(key, bytes) {
        if (objects.has(key)) return false;
        objects.set(key, bytes.slice());
        return true;
      },
      async getBytes(key) {
        return objects.get(key) ?? null;
      },
    };
    const v1 = await fixtureRuntime('A', 'B', { cliExecutable: 'package/bin/kilo' });
    const v2 = await fixtureRuntime('B', 'B');
    await publishRuntimeRelease(store, v1);
    await publishRuntimeRelease(store, v2);
    const seeded = (runtime: typeof v1) => ({
      sha: sha256(serializeRuntimeRelease(runtime.descriptor)),
      descriptor: runtime.descriptor,
    });
    return { store, v1: seeded(v1), v2: seeded(v2) };
  }
  async function seedHandoff(
    store: ArtifactObjectStore,
    sourceSha: string,
    primary: { sha: string; descriptor: RuntimeReleaseDescriptor },
    kilo2?: { sha: string }
  ) {
    const cli = primary.descriptor.artifacts.find(artifact => artifact.role === 'cli')!;
    const control = primary.descriptor.artifacts.find(artifact => artifact.role === 'control')!;
    await store.putIfAbsent(
      runtimeHandoffKey(sourceSha),
      Buffer.from(
        JSON.stringify({
          format: 1,
          sourceSha,
          base,
          descriptorSha256: primary.sha,
          ...(kilo2 === undefined ? {} : { kilo2DescriptorSha256: kilo2.sha }),
          artifacts: [
            { role: 'cli', sha256: cli.sha256 },
            { role: 'control', sha256: control.sha256 },
          ],
          compatibility: {
            abi: primary.descriptor.abi,
            bootstrap: primary.descriptor.bootstrap,
            protocol: primary.descriptor.protocol,
            platform: primary.descriptor.platform,
          },
        })
      ),
      'application/json'
    );
  }
  const startup = { mode: 'downloaded', image: 'runtime-free' } as const;
  type RenderedConfig = {
    vars: Record<string, unknown>;
    containers: Array<{ images: Record<string, { image: string }> }>;
  };
  const render = (
    f: Seeded,
    sourceSha: string,
    catalog: RuntimeTargetStartup
  ): Promise<RenderedConfig> =>
    prepareRuntimeDeployment({
      config: JSON.parse(config()),
      environment: 'production',
      startup: catalog,
      sourceSha,
      bucket: 'runtime-test',
      accountId,
      baseInputId: base.inputId,
      store: f.store,
      verifyBase: () => undefined,
    }) as Promise<RenderedConfig>;

  it('renders the historical dual-descriptor contract for a legacy catalog and handoff', async () => {
    const f = await seeded();
    const sourceSha = 'e'.repeat(40);
    await seedHandoff(f.store, sourceSha, f.v1, f.v2);
    const rendered = await render(f, sourceSha, {
      ...startup,
      kilo2: { orgIds: '*', allSessionOrgIds: '*' },
    });
    expect(rendered.vars).toMatchObject({
      RUNTIME_STARTUP_MODE: 'downloaded',
      NATIVE_RUNTIME_IMAGE: 'runtime-free',
      RUNTIME_RELEASE_DESCRIPTOR: f.v1.sha,
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: f.v2.sha,
      RUNTIME_KILO2_ORG_IDS: '*',
      RUNTIME_KILO2_ALL_SESSION_ORG_IDS: '*',
    });
    expect(rendered.containers[0].images['runtime-free'].image).toBe(base.image);
  });

  it('renders the historical Kilo v1-only contract when its handoff has no v2 release', async () => {
    const f = await seeded();
    const sourceSha = 'd'.repeat(40);
    await seedHandoff(f.store, sourceSha, f.v1);
    const rendered = await render(f, sourceSha, startup);
    expect(rendered.vars).toMatchObject({ RUNTIME_RELEASE_DESCRIPTOR: f.v1.sha });
    expect(rendered.vars).not.toHaveProperty('RUNTIME_RELEASE_DESCRIPTOR_KILO2');
    expect(rendered.vars).not.toHaveProperty('RUNTIME_KILO2_ORG_IDS');
  });

  it('renders the Kilo v2-only contract for the current catalog and handoff', async () => {
    const f = await seeded();
    const sourceSha = 'b'.repeat(40);
    await seedHandoff(f.store, sourceSha, f.v2);
    const rendered = await render(f, sourceSha, startup);
    expect(rendered.vars).toMatchObject({ RUNTIME_RELEASE_DESCRIPTOR: f.v2.sha });
    expect(rendered.vars).not.toHaveProperty('RUNTIME_RELEASE_DESCRIPTOR_KILO2');
    expect(rendered.vars).not.toHaveProperty('RUNTIME_KILO2_ORG_IDS');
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
