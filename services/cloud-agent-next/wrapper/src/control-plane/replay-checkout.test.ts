import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  findReplaySnapshotCapabilityInCheckout,
  ReplayCheckoutScrubError,
  scrubReplaySnapshotCheckout,
} from './replay-checkout.js';

const capability = 'synthetic-capability-496';
const snapshotUrl = `https://sealed-snapshots.example.com/s/${capability}/repo.git`;
const roots: string[] = [];

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`);
  return result.stdout;
}

async function repository(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'replay-checkout-'));
  roots.push(root);
  const checkout = path.join(root, 'checkout');
  await fs.mkdir(checkout);
  git(checkout, ['init', '-q']);
  git(checkout, ['config', 'user.email', 'user-1@example.com']);
  git(checkout, ['config', 'user.name', 'user-1']);
  await fs.writeFile(path.join(checkout, 'README.md'), 'fixture\n');
  git(checkout, ['add', '.']);
  git(checkout, ['commit', '-q', '-m', 'fixture']);
  git(checkout, ['remote', 'add', 'origin', snapshotUrl]);
  return checkout;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe('scrubReplaySnapshotCheckout', () => {
  test('removes the origin remote, FETCH_HEAD, reflogs and every metadata copy of the snapshot URL', async () => {
    const checkout = await repository();
    const gitDir = path.join(checkout, '.git');
    await fs.writeFile(path.join(gitDir, 'FETCH_HEAD'), `${snapshotUrl}\n`);
    await fs.mkdir(path.join(gitDir, 'logs', 'refs', 'remotes', 'origin'), { recursive: true });
    await fs.writeFile(path.join(gitDir, 'logs', 'HEAD'), `clone: from ${snapshotUrl}\n`);
    await fs.writeFile(
      path.join(gitDir, 'logs', 'refs', 'remotes', 'origin', 'HEAD'),
      `${snapshotUrl}\n`
    );
    await fs.writeFile(path.join(gitDir, 'snapshot-note'), `source=${snapshotUrl}\n`);
    await fs.writeFile(path.join(gitDir, 'capability-note'), `${capability}\n`);

    expect(await findReplaySnapshotCapabilityInCheckout([checkout], snapshotUrl)).toContain(
      path.join(gitDir, 'config')
    );

    await scrubReplaySnapshotCheckout({ roots: [checkout], snapshotUrl });

    const config = await fs.readFile(path.join(gitDir, 'config'), 'utf8');
    expect(config).not.toContain('remote "origin"');
    expect(config).not.toContain(snapshotUrl);
    expect(config).not.toContain(capability);
    for (const removed of ['FETCH_HEAD', 'logs', 'snapshot-note', 'capability-note']) {
      let missing = false;
      try {
        await fs.stat(path.join(gitDir, removed));
      } catch {
        missing = true;
      }
      expect(missing, removed).toBe(true);
    }
    expect(await findReplaySnapshotCapabilityInCheckout([checkout], snapshotUrl)).toEqual([]);
    expect(git(checkout, ['remote']).trim()).toBe('');
    expect(git(checkout, ['status', '--short']).trim()).toBe('');
    expect(git(checkout, ['log', '--oneline'])).toContain('fixture');
  });

  test('refuses when the capability remains in the model-readable checkout', async () => {
    const checkout = await repository();
    await fs.writeFile(
      path.join(checkout, 'leaked-source.txt'),
      `This file still holds ${capability}\n`
    );
    let refusal: unknown;
    try {
      await scrubReplaySnapshotCheckout({ roots: [checkout], snapshotUrl });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ReplayCheckoutScrubError);
    expect((refusal as Error).message).toBe(
      'Replay checkout still contains the snapshot capability'
    );
  });

  test('refuses when the capability remains in a symlink target', async () => {
    const checkout = await repository();
    await fs.symlink(`/outside/${capability}/repo.git`, path.join(checkout, 'leak-link'));
    let refusal: unknown;
    try {
      await scrubReplaySnapshotCheckout({ roots: [checkout], snapshotUrl });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ReplayCheckoutScrubError);
    expect((refusal as Error).message).toBe(
      'Replay checkout still contains the snapshot capability'
    );
  });

  test('refuses a snapshot source without a capability path', async () => {
    const checkout = await repository();
    let refusal: unknown;
    try {
      await scrubReplaySnapshotCheckout({
        roots: [checkout],
        snapshotUrl: 'https://sealed-snapshots.example.com/repo.git',
      });
    } catch (error) {
      refusal = error;
    }
    expect((refusal as Error).message).toBe('Replay snapshot source has no capability path');
  });

  test('refuses a git directory that escapes the checkout', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'replay-checkout-escape-'));
    roots.push(root);
    await fs.writeFile(path.join(root, '.git'), 'gitdir: ../outside\n');
    let refusal: unknown;
    try {
      await scrubReplaySnapshotCheckout({ roots: [root], snapshotUrl });
    } catch (error) {
      refusal = error;
    }
    expect((refusal as Error).message).toBe('Replay checkout git directory is invalid');
  });
});
