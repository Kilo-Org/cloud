import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { operatorClientConfig } from './connection.ts';
import {
  applyMigrations,
  loadMigrations,
  MIGRATIONS_DIR,
  MigrationLockTimeoutError,
  readAppliedPrefixLength,
} from './migrator.ts';

const checkout = realpathSync(fileURLToPath(new URL('../../../', import.meta.url).href));

/** `--deadline`: the end of the approved window, a UTC time. */
const deadlineSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/)
  .transform(value => Date.parse(value))
  .pipe(z.number().int());

/** `--main-url`: the repository whose `main` must carry the checkout's migration files. */
const mainUrlSchema = z.string().regex(/^(https:\/\/|\/)[^\s]+$/);

/**
 * Whether `main` at `url` still allows this run's pending files, in order: each one must be
 * `main`'s file, byte for byte, and a migration `main` added must not sort before one of them
 * (otherwise that migration would have to run first). A newer migration on `main` sorts after
 * this run's last file and waits for its own run.
 */
async function mainMigrationsMatch(
  url: string,
  timeout: number,
  known: readonly string[],
  pending: readonly string[]
): Promise<boolean> {
  const git = promisify(execFile);
  const dir = await mkdtemp(join(tmpdir(), 'uts-main-'));
  try {
    await git('git', ['init', '--bare', '--quiet', dir], { timeout });
    await git(
      'git',
      ['--git-dir', dir, 'fetch', '--quiet', '--no-tags', '--depth=1', url, 'main'],
      {
        timeout,
      }
    );
    const tip = (
      await git('git', ['--git-dir', dir, 'rev-parse', 'FETCH_HEAD'], { timeout })
    ).stdout.trim();
    const prefix = relative(checkout, MIGRATIONS_DIR);
    const tree = await git('git', ['--git-dir', dir, 'ls-tree', '-r', tip, '--', prefix], {
      timeout,
    });
    const remote = new Map<string, string>();
    for (const line of tree.stdout.split('\n')) {
      const entry = /^[0-7]{6} blob ([0-9a-f]+)\t(.+)$/.exec(line);
      if (entry === null || entry[1] === undefined || entry[2] === undefined) continue;
      remote.set(entry[2].slice(prefix.length + 1), entry[1]);
    }
    if (pending.length > 0) {
      // The working files are what the run applies, so compare their object ids, not HEAD's.
      const local = await git(
        'git',
        ['-C', checkout, 'hash-object', '--', ...pending.map(name => join(MIGRATIONS_DIR, name))],
        { timeout }
      );
      const ids = local.stdout.trim().split('\n');
      if (ids.length !== pending.length) return false;
      if (!pending.every((name, index) => remote.get(name) === ids[index])) return false;
    }
    const last = pending[pending.length - 1];
    if (last !== undefined) {
      // Only a migration main added beyond this checkout can require an earlier run.
      const checkoutNames = new Set(known);
      for (const name of remote.keys()) {
        if (!name.endsWith('.sql') || checkoutNames.has(name)) continue;
        if (name < last) return false;
      }
    }
    return true;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const targetSchema = z.strictObject({
  projectRef: z.string().regex(/^[a-z0-9]{20}$/),
  caSha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** The provider's IPv4 session pooler for this project, reached as `postgres.<projectRef>`. */
  poolerHost: z
    .string()
    .regex(/^aws-\d+-[a-z]+-[a-z]+-\d+\.pooler\.supabase\.com$/)
    .optional(),
});

function readTarget(): z.infer<typeof targetSchema> {
  const { homedir, uid } = userInfo();
  const home = realpathSync(homedir);
  const config = join(home, '.config');
  const policyDir = join(config, 'kilo');
  const file = join(policyDir, 'uts-migration-target.json');
  if (file.startsWith(`${checkout}${sep}`) || realpathSync(file) !== file) {
    throw new Error('The operator policy must be outside the checkout and not use symlinks');
  }
  for (const directory of [home, config, policyDir]) {
    const stat = statSync(directory);
    if (stat.uid !== uid || (stat.mode & 0o022) !== 0) {
      throw new Error('The operator policy directories must not be writable by other users');
    }
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o022) !== 0) {
      throw new Error('The operator policy must be an operator-owned protected file');
    }
    return targetSchema.parse(JSON.parse(readFileSync(fd, 'utf8')));
  } finally {
    closeSync(fd);
  }
}

function pinnedConnection(url: URL): pg.ClientConfig {
  const target = readTarget();
  const endpointMatches =
    url.hostname === `db.${target.projectRef}.supabase.co`
      ? (url.port === '' || url.port === '5432') && url.username === 'postgres'
      : url.hostname === target.poolerHost &&
        url.port === '5432' &&
        url.username === `postgres.${target.projectRef}`;
  if (
    !endpointMatches ||
    url.pathname !== '/postgres' ||
    !url.password ||
    url.hash ||
    url.searchParams.getAll('sslmode').length !== 1 ||
    url.searchParams.get('sslmode') !== 'verify-full' ||
    url.searchParams.getAll('sslrootcert').length !== 1
  ) {
    throw new Error('Database URL does not match the pinned target');
  }
  return operatorClientConfig(url.href, path => {
    const ca = readFileSync(path);
    if (createHash('sha256').update(ca).digest('hex') !== target.caSha256) {
      throw new Error('Database CA does not match the pinned digest');
    }
    return ca.toString('utf8');
  });
}

let failure = 'Invalid migration arguments or database connection policy.';
try {
  const { values } = parseArgs({
    options: {
      status: { type: 'boolean' },
      expect: { type: 'string' },
      apply: { type: 'boolean' },
      deadline: { type: 'string' },
      'main-url': { type: 'string' },
    },
  });
  if (values.status ? values.expect !== undefined || values.apply : values.expect === undefined) {
    throw new Error('Use --status alone or supply --expect with optional --apply');
  }
  if (!values.apply && (values.deadline !== undefined || values['main-url'] !== undefined)) {
    throw new Error('--deadline and --main-url bound an apply');
  }
  const expected = values.expect ? values.expect.split(',') : [];
  const deadline =
    values.deadline === undefined ? undefined : deadlineSchema.parse(values.deadline);
  const mainUrl =
    values['main-url'] === undefined ? undefined : mainUrlSchema.parse(values['main-url']);
  const url = new URL(z.string().parse(process.env.UTS_MIGRATION_DATABASE_URL));
  const config = pinnedConnection(url);

  failure = 'Could not load migration files.';
  const migrations = await loadMigrations();
  failure = 'Could not establish the required database connection.';
  const client = new pg.Client({
    ...config,
    options: values.apply
      ? '-c search_path=public'
      : '-c search_path=public -c default_transaction_read_only=on',
    connectionTimeoutMillis: 10_000,
  });
  client.on('error', () => {
    console.error('The database connection was lost. Check the ledger before retrying.');
    process.exitCode = 1;
  });
  try {
    await client.connect();
    if (!values.apply) {
      failure = 'Could not make the database session read-only.';
      // The session pooler drops startup options, so set read-only in the session and check it.
      await client.query('SET default_transaction_read_only = on');
      const { rows } = await client.query<{ default_transaction_read_only: string }>(
        'SHOW default_transaction_read_only'
      );
      if (rows[0]?.default_transaction_read_only !== 'on') {
        throw new Error('The session is not read-only');
      }
    }
    const matchesExpected = (pending: readonly string[]): boolean => {
      for (const name of pending) console.log(`pending ${name}`);
      if (pending.length === expected.length && pending.every((name, i) => name === expected[i])) {
        return true;
      }
      console.error('Pending migrations do not match the expected ordered list.');
      process.exitCode = 1;
      return false;
    };

    if (!values.apply) {
      failure = 'Could not read a ledger that matches this release checkout.';
      const prefixLength = await readAppliedPrefixLength(client, migrations);
      if (values.status) {
        for (const [index, { name, checksum }] of migrations.entries()) {
          console.log(index < prefixLength ? `applied ${name} ${checksum}` : `pending ${name}`);
        }
      } else {
        matchesExpected(migrations.slice(prefixLength).map(({ name }) => name));
      }
    } else {
      failure = 'Migration did not complete. Check the ledger before retrying.';
      const { rows } = await client.query<{ writable: boolean }>(
        `SELECT NOT pg_catalog.pg_is_in_recovery()
            AND pg_catalog.current_setting('transaction_read_only') = 'off' AS writable`
      );
      if (!rows[0]?.writable) {
        failure = 'The pinned database is not a writable primary.';
        throw new Error(failure);
      }
      // Under the lock, right before the first write: the list, the window, main, the window again.
      const refuse = (message: string): false => {
        console.error(message);
        process.exitCode = 1;
        return false;
      };
      const windowOver = (): boolean => deadline !== undefined && Date.now() >= deadline;
      const approve = async (pending: readonly string[]): Promise<boolean> => {
        if (!matchesExpected(pending)) return false;
        if (windowOver()) return refuse('The migration window has ended; nothing was applied.');
        if (mainUrl !== undefined) {
          const timeout = deadline === undefined ? 30_000 : Math.max(1_000, deadline - Date.now());
          const names = migrations.map(({ name }) => name);
          const fresh = await mainMigrationsMatch(mainUrl, timeout, names, pending).catch(
            () => false
          );
          if (!fresh) {
            return refuse(
              'main has changed the migrations since this commit; nothing was applied.'
            );
          }
        }
        if (windowOver()) return refuse('The migration window has ended; nothing was applied.');
        return true;
      };
      const run = await applyMigrations(client, migrations, approve, deadline);
      for (const name of run.applied) console.log(`applied ${name}`);
    }
  } finally {
    await client.end();
  }
} catch (error) {
  console.error(
    error instanceof MigrationLockTimeoutError
      ? 'The migration lock was not free before the deadline; nothing was applied.'
      : failure
  );
  process.exitCode = 1;
}
