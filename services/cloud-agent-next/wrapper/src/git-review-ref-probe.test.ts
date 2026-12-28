import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  checkoutSyntheticReviewRef,
  type ReviewCheckoutProbe,
  type ReviewCheckoutSnapshot,
  type ReviewCheckoutTimings,
} from './git-review-ref';
import { git } from './utils';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_LFS_SKIP_SMUDGE: '1',
  GIT_TRACE: '1',
};

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

let root: string;
let origin: string;
let workspace: string;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-probe-'));
  origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  await fs.mkdir(seed);
  runGit(seed, ['init', '-q', '-b', 'main']);
  await fs.writeFile(path.join(seed, '.gitattributes'), '*.bin filter=lfs\n');
  await fs.writeFile(path.join(seed, 'README'), 'readme\n');
  runGit(seed, ['add', '.']);
  runGit(seed, ['commit', '-q', '-m', 'seed']);
  runGit(seed, ['update-ref', 'refs/pull/1/head', 'HEAD']);
  runGit(root, ['init', '-q', '--bare', origin]);
  runGit(origin, ['config', 'uploadpack.allowFilter', 'true']);
  runGit(seed, ['remote', 'add', 'origin', origin]);
  runGit(seed, ['push', '-q', 'origin', 'main', 'refs/pull/1/head:refs/pull/1/head']);
});

beforeEach(async () => {
  workspace = path.join(root, `workspace-${Math.random().toString(36).slice(2)}`);
  runGit(root, [
    'clone',
    '-q',
    '--filter=blob:none',
    '--no-checkout',
    `file://${origin}`,
    workspace,
  ]);
});

afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function runProbe(options: {
  preloadAttributes: boolean;
  delayCheckoutMs?: number;
}): Promise<{
  timings: ReviewCheckoutTimings;
  probe: ReviewCheckoutProbe;
  calls: Array<{ args: string[]; stderr: string }>;
}> {
  runGit(workspace, ['fetch', '-q', 'origin', 'refs/pull/1/head']);
  if (options.preloadAttributes) {
    execFileSync('git', ['show', 'FETCH_HEAD:.gitattributes'], {
      cwd: workspace,
      env: ENV,
      stdio: 'ignore',
    });
  }
  const calls: Array<{ args: string[]; stderr: string }> = [];
  let snapshot: ReviewCheckoutSnapshot | undefined;
  let probe: ReviewCheckoutProbe | undefined;
  const settled = Promise.withResolvers<ReviewCheckoutProbe>();
  await checkoutSyntheticReviewRef({
    runGit: async (args, processOptions) => {
      if (args[0] === 'checkout' && options.delayCheckoutMs !== undefined) {
        await delay(options.delayCheckoutMs);
      }
      const result = await git(args, {
        ...processOptions,
        cwd: workspace,
        env: ENV,
        inheritEnv: false,
      });
      calls.push({ args, stderr: result.stderr });
      return result;
    },
    workspacePath: workspace,
    branchName: 'refs/pull/1/head',
    onReviewCheckout: value => {
      snapshot = value;
    },
    onReviewCheckoutProbe: value => {
      probe = value;
      settled.resolve(value);
    },
  });
  if (snapshot === undefined) throw new Error('missing checkout timings');
  return { timings: snapshot().timings, probe: probe ?? (await settled.promise), calls };
}

describe('review checkout metadata probe', () => {
  it('reports unknown on a cold blobless checkout and leaves the fetch to checkout', async () => {
    const { timings, probe, calls } = await runProbe({
      preloadAttributes: false,
      delayCheckoutMs: 250,
    });

    expect(timings).toMatchObject({
      reviewRefFetchMs: expect.any(Number),
      checkoutMs: expect.any(Number),
    });
    expect(probe).toEqual({ treeEntryCount: 2, rootLfsRule: 'unknown' });
    const probes = calls.filter(call => call.args[0] === '--no-lazy-fetch');
    expect(probes).toHaveLength(3);
    for (const probe of probes) expect(probe.stderr).not.toContain('fetch origin');
    const checkout = calls.find(call => call.args[0] === 'checkout');
    expect(checkout?.stderr).toContain('fetch origin');
    expect(await fs.readFile(path.join(workspace, '.gitattributes'), 'utf8')).toBe(
      '*.bin filter=lfs\n'
    );
  });

  it('reads a preloaded local attributes blob without fetching a blob', async () => {
    const { timings, probe, calls } = await runProbe({ preloadAttributes: true });

    expect(timings).toMatchObject({
      reviewRefFetchMs: expect.any(Number),
      checkoutMs: expect.any(Number),
    });
    expect(probe).toEqual({ treeEntryCount: 2, rootLfsRule: 'declared' });
    const probes = calls.filter(call => call.args[0] === '--no-lazy-fetch');
    expect(probes).toHaveLength(3);
    for (const probe of probes) expect(probe.stderr).not.toContain('fetch origin');
    expect(await fs.readdir(workspace)).toContain('README');
  });
});
