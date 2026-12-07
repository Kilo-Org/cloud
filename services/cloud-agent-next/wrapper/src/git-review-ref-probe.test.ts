import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ControlPlaneReviewCheckoutDiagnostics } from '../../src/shared/control-plane-protocol.js';
import { checkoutSyntheticReviewRef } from './git-review-ref';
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

let root: string;
let origin: string;
let workspace: string;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-probe-'));
  origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  workspace = path.join(root, 'workspace');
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
  runGit(root, [
    'clone',
    '-q',
    '--filter=blob:none',
    '--no-checkout',
    `file://${origin}`,
    workspace,
  ]);
  // Fetch the review ref and only its root attributes blob. Every other blob
  // stays missing, so the probe has nothing to read for the tree count and the
  // checkout still has to fetch the README.
  runGit(workspace, ['fetch', '-q', 'origin', 'refs/pull/1/head']);
  execFileSync('git', ['show', 'FETCH_HEAD:.gitattributes'], {
    cwd: workspace,
    env: ENV,
    stdio: 'ignore',
  });
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('review checkout metadata probe', () => {
  it('reads local tree metadata without fetching a blob', async () => {
    const calls: Array<{ args: string[]; stderr: string }> = [];
    const diagnostics: ControlPlaneReviewCheckoutDiagnostics[] = [];
    await checkoutSyntheticReviewRef({
      runGit: async (args, options) => {
        const result = await git(args, {
          ...options,
          cwd: workspace,
          env: ENV,
          inheritEnv: false,
        });
        calls.push({ args, stderr: result.stderr });
        return result;
      },
      workspacePath: workspace,
      branchName: 'refs/pull/1/head',
      onReviewCheckout: value => diagnostics.push(value),
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      treeEntryCount: 2,
      rootLfsRule: 'declared',
      reviewRefFetchMs: expect.any(Number),
      checkoutMs: expect.any(Number),
    });
    const probes = calls.filter(call => call.args[0] === '--no-lazy-fetch');
    expect(probes).toHaveLength(3);
    for (const probe of probes) expect(probe.stderr).not.toContain('fetch origin');
    const checkout = calls.find(call => call.args[0] === 'checkout');
    expect(checkout?.stderr).toContain('fetch origin');
    expect(await fs.readdir(workspace)).toContain('README');
  });
});
