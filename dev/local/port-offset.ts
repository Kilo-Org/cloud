import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

function isPrimaryWorktree(repoRoot: string): boolean {
  const [gitDir, commonDir] = execFileSync('git', ['rev-parse', '--git-dir', '--git-common-dir'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .trim()
    .split(/\r?\n/);
  return resolve(repoRoot, gitDir) === resolve(repoRoot, commonDir);
}

function validPortOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 5000;
}

function parsePortOffset(value: string): number {
  return /^\d{1,4}$/.test(value) ? Number(value) : Number.NaN;
}

export function readPersistedPortOffset(repoRoot: string): number | undefined {
  const logs = join(repoRoot, 'dev', 'logs');
  try {
    const value = parsePortOffset(readFileSync(join(logs, 'port-offset'), 'utf8').trim());
    if (validPortOffset(value)) return value;
  } catch {
    // A stack started before the dedicated file may still have a manifest.
  }
  try {
    const value = JSON.parse(readFileSync(join(logs, 'manifest.json'), 'utf8'))?.portOffset;
    return validPortOffset(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function computePortOffset(args: {
  explicit: string | undefined;
  persisted?: number;
  isPrimary: boolean;
  slug: string;
}): number {
  const { explicit, slug } = args;
  if (explicit !== undefined && explicit !== 'auto') {
    const value = parsePortOffset(explicit);
    if (!validPortOffset(value)) throw new Error(`Invalid KILO_PORT_OFFSET: ${explicit}`);
    return value;
  }
  // dev:start may have probed away from the default, even in the primary checkout.
  const persisted = args.persisted;
  if (persisted !== undefined) return persisted;
  if (args.isPrimary) return 0;
  let hash = 0;
  for (let i = 0; i < slug.length; i++) {
    hash = ((hash << 5) - hash + slug.charCodeAt(i)) | 0;
  }
  const bucket = ((hash % 50) + 50) % 50;
  return (bucket === 0 ? 50 : bucket) * 100;
}

export function readLocalPortOffset(
  env: Record<string, string | undefined> = process.env,
  repoRoot = resolve(import.meta.dirname, '../..')
): number {
  return computePortOffset({
    explicit: env.KILO_PORT_OFFSET,
    slug: basename(repoRoot),
    get persisted() {
      return readPersistedPortOffset(repoRoot);
    },
    get isPrimary() {
      return isPrimaryWorktree(repoRoot);
    },
  });
}
