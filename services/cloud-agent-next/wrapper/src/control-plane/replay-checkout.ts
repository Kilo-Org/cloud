import fs from 'node:fs/promises';
import path from 'node:path';
import { replaySnapshotCapabilityFromUrl } from '../../../src/shared/replay-snapshot.js';

export class ReplayCheckoutScrubError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayCheckoutScrubError';
  }
}

export type ScrubReplayCheckoutInput = {
  roots: readonly string[];
  snapshotUrl: string;
};

function containsNeedle(buffer: Buffer, needles: readonly Buffer[]): boolean {
  return needles.some(needle => buffer.includes(needle));
}

async function fileContains(file: string, needles: readonly Buffer[]): Promise<boolean> {
  const handle = await fs.open(file, 'r');
  try {
    const maxNeedle = Math.max(...needles.map(needle => needle.length));
    const buffer = Buffer.alloc(64 * 1024);
    let overlap = Buffer.alloc(0);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) return false;
      const chunk = Buffer.concat([overlap, buffer.subarray(0, bytesRead)]);
      if (containsNeedle(chunk, needles)) return true;
      overlap = chunk.subarray(Math.max(0, chunk.length - maxNeedle + 1));
    }
  } finally {
    await handle.close();
  }
}

async function walkRegularFiles(
  directory: string,
  visit: (file: string, relative: string) => Promise<void>,
  relative = '',
  visitSymlink?: (file: string, relative: string) => Promise<void>
): Promise<void> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    const nextRelative = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      await walkRegularFiles(full, visit, nextRelative, visitSymlink);
    } else if (entry.isFile()) {
      await visit(full, nextRelative);
    } else if (entry.isSymbolicLink() && visitSymlink) {
      await visitSymlink(full, nextRelative);
    }
  }
}

function sanitizeGitConfig(text: string, needles: readonly Buffer[]): string {
  const lines = text.split(/\r?\n/);
  const blocks: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (/^\s*\[/.test(line) && current.length > 0) {
      blocks.push(current);
      current = [];
    }
    current.push(line);
  }
  if (current.length > 0) blocks.push(current);
  const result: string[] = [];
  for (const block of blocks) {
    const header = block[0] ?? '';
    if (/^\s*\[remote\s+"origin"\]/i.test(header)) continue;
    if (
      /^\s*\[remote\s+"/i.test(header) &&
      block.some(line => containsNeedle(Buffer.from(line), needles))
    ) {
      continue;
    }
    for (const line of block) {
      if (containsNeedle(Buffer.from(line), needles)) continue;
      if (/^\s*(?:remote|merge)\s*=\s*(?:origin|refs\/heads\/)/.test(line)) continue;
      result.push(line);
    }
  }
  return result.join('\n');
}

async function resolveGitDirectory(root: string): Promise<string | undefined> {
  const dotGit = path.join(root, '.git');
  let entry;
  try {
    entry = await fs.lstat(dotGit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (entry.isDirectory()) return dotGit;
  if (!entry.isFile()) return undefined;
  const contents = await fs.readFile(dotGit, 'utf8');
  const match = /^gitdir:\s*(.+)$/m.exec(contents);
  if (!match?.[1]) throw new ReplayCheckoutScrubError('Replay checkout git directory is invalid');
  const resolved = path.resolve(root, match[1].trim());
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ReplayCheckoutScrubError('Replay checkout git directory is invalid');
  }
  return resolved;
}

async function scrubGitDirectory(gitDir: string, needles: readonly Buffer[]): Promise<void> {
  const configPath = path.join(gitDir, 'config');
  try {
    const config = await fs.readFile(configPath, 'utf8');
    const sanitized = sanitizeGitConfig(config, needles);
    if (sanitized !== config) await fs.writeFile(configPath, sanitized);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await fs.rm(path.join(gitDir, 'FETCH_HEAD'), { force: true });
  await fs.rm(path.join(gitDir, 'logs'), { recursive: true, force: true });
  await fs.rm(path.join(gitDir, 'refs', 'remotes', 'origin'), { recursive: true, force: true });
  await walkRegularFiles(
    gitDir,
    async (file, relative) => {
      if (relative === 'config') return;
      if (!(await fileContains(file, needles))) return;
      if (relative.split('/')[0] === 'objects' || relative === 'index') {
        throw new ReplayCheckoutScrubError(
          'Replay checkout metadata still contains the snapshot capability'
        );
      }
      await fs.rm(file, { force: true });
    },
    '',
    async (file, relative) => {
      const target = await fs.readlink(file);
      if (containsNeedle(Buffer.from(target), needles)) {
        if (relative === 'config') {
          throw new ReplayCheckoutScrubError(
            'Replay checkout metadata still contains the snapshot capability'
          );
        }
        await fs.rm(file, { force: true });
      }
    }
  );
}

/**
 * Remove the snapshot transport URL and its bearer capability from a replay
 * checkout before Kilo starts. Shared repository preparation stays unchanged;
 * this replay-only scrub removes the origin remote, FETCH_HEAD, reflogs and any
 * other stored metadata copy, then verifies the capability is gone everywhere
 * in the model-readable checkout. A remaining copy fails closed.
 */
export async function scrubReplaySnapshotCheckout(input: ScrubReplayCheckoutInput): Promise<void> {
  const capability = replaySnapshotCapabilityFromUrl(input.snapshotUrl);
  if (capability === null) {
    throw new ReplayCheckoutScrubError('Replay snapshot source has no capability path');
  }
  const needles = [Buffer.from(input.snapshotUrl, 'utf8'), Buffer.from(capability, 'utf8')];
  for (const root of input.roots) {
    const gitDir = await resolveGitDirectory(root);
    if (gitDir !== undefined) await scrubGitDirectory(gitDir, needles);
  }
  for (const root of input.roots) {
    await walkRegularFiles(
      root,
      async file => {
        if (await fileContains(file, needles)) {
          throw new ReplayCheckoutScrubError(
            'Replay checkout still contains the snapshot capability'
          );
        }
      },
      '',
      async file => {
        const target = await fs.readlink(file);
        if (containsNeedle(Buffer.from(target), needles)) {
          throw new ReplayCheckoutScrubError(
            'Replay checkout still contains the snapshot capability'
          );
        }
      }
    );
  }
}

export async function findReplaySnapshotCapabilityInCheckout(
  roots: readonly string[],
  snapshotUrl: string
): Promise<string[]> {
  const capability = replaySnapshotCapabilityFromUrl(snapshotUrl);
  if (capability === null) return [];
  const needles = [Buffer.from(snapshotUrl, 'utf8'), Buffer.from(capability, 'utf8')];
  const matches: string[] = [];
  for (const root of roots) {
    await walkRegularFiles(
      root,
      async file => {
        if (await fileContains(file, needles)) matches.push(file);
      },
      '',
      async file => {
        const target = await fs.readlink(file);
        if (containsNeedle(Buffer.from(target), needles)) matches.push(file);
      }
    );
  }
  return matches;
}
