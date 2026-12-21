import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  classifyWorkspace,
  readWorkspaceStamp,
  snapshotProvenanceMismatch,
  workspaceStampPath,
  writeWorkspaceStamp,
} from './workspace-stamp.js';

// Lineage that wrappers which captured session snapshots wrote; still readable.
const LINEAGE = { capturedAt: 1_000, generation: 0 };

let root: string;
let directory: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'stamp-'));
  directory = path.join(root, 'app');
  await fs.mkdir(path.join(directory, '.git'), { recursive: true });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('workspace stamp', () => {
  it('lives inside .git for a repository and beside the directory otherwise', () => {
    expect(workspaceStampPath('/workspace/app', true)).toBe(
      '/workspace/app/.git/kilo-workspace.json'
    );
    expect(workspaceStampPath('/workspace/app', false)).toBe('/workspace/app.kilo-workspace.json');
  });

  it('round-trips the current shape without lineage', async () => {
    await writeWorkspaceStamp(directory, true, { allocationId: 'builder', commit: 'c1' });
    expect(await readWorkspaceStamp(directory)).toEqual({
      allocationId: 'builder',
      commit: 'c1',
    });
  });

  it('round-trips and replaces without leaving a temporary file', async () => {
    await writeWorkspaceStamp(directory, true, { ...LINEAGE, allocationId: 'a', commit: 'c1' });
    await writeWorkspaceStamp(directory, true, { ...LINEAGE, allocationId: 'b', commit: 'c2' });

    expect(await readWorkspaceStamp(directory)).toEqual({
      ...LINEAGE,
      allocationId: 'b',
      commit: 'c2',
    });
    expect(await fs.readdir(path.join(directory, '.git'))).toEqual(['kilo-workspace.json']);
  });

  it('does not follow a linked stamp or .git directory', async () => {
    const outside = path.join(root, 'outside');
    await fs.mkdir(outside);
    const privateFile = path.join(outside, 'kilo-workspace.json');
    const original = JSON.stringify({ allocationId: 'outside', commit: '' });
    await fs.writeFile(privateFile, original);

    const stamp = workspaceStampPath(directory, true);
    await fs.symlink(privateFile, stamp);
    expect(await readWorkspaceStamp(directory)).toBeNull();
    await writeWorkspaceStamp(directory, true, { allocationId: 'local', commit: '' });
    expect(await readWorkspaceStamp(directory)).toMatchObject({ allocationId: 'local' });
    expect(await fs.readFile(privateFile, 'utf8')).toBe(original);

    const gitDir = path.join(directory, '.git');
    await fs.rm(gitDir, { recursive: true });
    await fs.symlink(outside, gitDir);
    expect(await readWorkspaceStamp(directory)).toBeNull();
    const error: unknown = await writeWorkspaceStamp(directory, true, {
      allocationId: 'local',
      commit: '',
    }).catch(error => error);
    expect(error).toMatchObject({ message: 'The workspace stamp directory could not be opened' });
    expect(await fs.readFile(privateFile, 'utf8')).toBe(original);
  });

  it('reads a missing, corrupt or foreign-shaped stamp as none', async () => {
    expect(await readWorkspaceStamp(directory)).toBeNull();
    const file = workspaceStampPath(directory, true);
    await fs.writeFile(file, 'not json');
    expect(await readWorkspaceStamp(directory)).toBeNull();
    await fs.writeFile(file, JSON.stringify({ allocationId: 'a' }));
    expect(await readWorkspaceStamp(directory)).toBeNull();
    await fs.writeFile(file, 'ready\n');
    expect(await readWorkspaceStamp(directory)).toBeNull();
  });

  it('replays N-1 and forward-compatible stamps through HEAD readers', async () => {
    const file = workspaceStampPath(directory, true);
    const fixtures = [
      { allocationId: 'legacy', commit: 'c0' },
      { ...LINEAGE, allocationId: 'lineage', commit: 'c1' },
      { allocationId: 'prepared', commit: 'c2', workspacePrepared: false },
      {
        allocationId: 'provenance',
        commit: 'c3',
        workspaceId: 'worktree-1',
        directory: '/workspace/a',
      },
    ] as const;
    for (const fixture of fixtures) {
      await fs.writeFile(file, JSON.stringify(fixture));
      expect(await readWorkspaceStamp(directory)).toEqual(fixture);
    }
    const forward = {
      allocationId: 'newer',
      commit: 'c4',
      workspaceId: 'worktree-1',
      directory: '/workspace/a',
      additiveField: 'from-newer-builder',
      nested: { version: 2 },
    };
    await fs.writeFile(file, JSON.stringify(forward));
    const stamp = await readWorkspaceStamp(directory);
    expect(stamp).toEqual({
      allocationId: 'newer',
      commit: 'c4',
      workspaceId: 'worktree-1',
      directory: '/workspace/a',
    });
    expect(classifyWorkspace({ hasGit: true, stamp, allocationId: 'newer' })).toBe('same');
    expect(
      snapshotProvenanceMismatch({
        stamp,
        snapshot: {
          sourceAllocationId: 'newer',
          workspaceId: 'worktree-1',
          directory: '/workspace/a',
        },
        directory: '/workspace/a',
        scopeId: 'worktree-1',
        allocationId: 'alloc-current',
      })
    ).toBeNull();
  });

  it('writes stamps that an N-1 strict reader accepts', async () => {
    const nMinusOneSchema = z
      .object({
        allocationId: z.string().min(1),
        commit: z.string(),
        workspaceId: z.string().min(1).optional(),
        directory: z.string().min(1).optional(),
        workspacePrepared: z.literal(false).optional(),
        capturedAt: z.number().int().nonnegative().optional(),
        generation: z.number().int().nonnegative().optional(),
      })
      .strict();
    const stamp = {
      allocationId: 'builder',
      commit: 'c1',
      workspaceId: 'worktree-1',
      directory: '/workspace/a',
    };
    await writeWorkspaceStamp(directory, true, stamp);
    const onDisk: unknown = JSON.parse(
      await fs.readFile(workspaceStampPath(directory, true), 'utf8')
    );
    const parsed = nMinusOneSchema.safeParse(onDisk);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual(stamp);
  });

  it('rejects an oversized stamp even when the prefix is valid JSON', async () => {
    const file = workspaceStampPath(directory, true);
    await fs.writeFile(file, '{"allocationId":"a","commit":"c"}' + ' '.repeat(16 * 1024));
    expect(await readWorkspaceStamp(directory)).toBeNull();
  });

  it.skipIf(process.platform !== 'linux')('returns without waiting for a FIFO writer', async () => {
    const file = workspaceStampPath(directory, true);
    expect(Bun.spawnSync(['mkfifo', file]).exitCode).toBe(0);
    expect(await readWorkspaceStamp(directory)).toBeNull();
  });

  it.each(['corrupt', 'invalid', 'unreadable'])(
    'does not fall back to a sidecar when the primary stamp is %s',
    async kind => {
      await writeWorkspaceStamp(directory, false, { allocationId: 'alloc-source', commit: '' });
      const primary = workspaceStampPath(directory, true);
      if (kind === 'unreadable') await fs.mkdir(primary);
      else await fs.writeFile(primary, kind === 'corrupt' ? 'invalid' : '{"allocationId":"other"}');
      expect(await readWorkspaceStamp(directory)).toBeNull();
    }
  );

  it('classifies a workspace from the filesystem alone', () => {
    const mine = { ...LINEAGE, allocationId: 'now', commit: 'c' };
    const other = { ...LINEAGE, allocationId: 'before', commit: 'c' };
    const input = { allocationId: 'now' };
    expect(classifyWorkspace({ ...input, hasGit: false, stamp: null })).toBe('empty');
    expect(classifyWorkspace({ ...input, hasGit: true, stamp: null })).toBe('unstamped');
    expect(classifyWorkspace({ ...input, hasGit: true, stamp: mine })).toBe('same');
    expect(classifyWorkspace({ ...input, hasGit: false, stamp: mine })).toBe('same');
    expect(classifyWorkspace({ ...input, hasGit: true, stamp: other })).toBe('foreign');
    expect(classifyWorkspace({ ...input, hasGit: false, stamp: other })).toBe('empty');
    expect(
      classifyWorkspace({ ...input, hasGit: false, stamp: { ...mine, workspacePrepared: false } })
    ).toBe('empty');
    expect(
      classifyWorkspace({ ...input, hasGit: true, stamp: { ...mine, workspacePrepared: false } })
    ).toBe('unstamped');
  });

  it('names the first snapshot provenance check a stamp fails', () => {
    const workspaceId = 'worktree-1';
    const snapshot = { sourceAllocationId: 'alloc-source', workspaceId, directory: '/workspace/a' };
    const stamp = {
      allocationId: 'alloc-source',
      commit: 'c',
      workspaceId,
      directory: '/workspace/a',
    };
    const input = {
      stamp,
      snapshot,
      directory: '/workspace/a',
      scopeId: workspaceId,
      allocationId: 'alloc-current',
    };
    expect(snapshotProvenanceMismatch(input)).toBeNull();
    expect(
      snapshotProvenanceMismatch({ ...input, stamp: { ...stamp, allocationId: 'alloc-current' } })
    ).toBeNull();
    expect(snapshotProvenanceMismatch({ ...input, stamp: null })).toBe('stamp_missing');
    expect(
      snapshotProvenanceMismatch({ ...input, stamp: { ...stamp, workspaceId: 'other' } })
    ).toBe('workspace_id');
    expect(
      snapshotProvenanceMismatch({ ...input, stamp: { ...stamp, directory: '/workspace/b' } })
    ).toBe('directory');
    expect(
      snapshotProvenanceMismatch({ ...input, snapshot: { ...snapshot, directory: '/workspace/b' } })
    ).toBe('snapshot_directory');
    expect(snapshotProvenanceMismatch({ ...input, scopeId: undefined })).toBe('scope');
    expect(
      snapshotProvenanceMismatch({ ...input, stamp: { ...stamp, allocationId: 'alloc-other' } })
    ).toBe('allocation');
  });
});
