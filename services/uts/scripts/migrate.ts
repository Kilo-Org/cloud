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
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { operatorClientConfig } from './connection.ts';
import {
  type Migration,
  DEFAULT_LOCK_TIMEOUT,
  applyMigrations,
  loadMigrations,
  migrationName,
  MigrationLockTimeoutError,
  readAppliedPrefixLength,
} from './migrator.ts';

export function migrateClientOptions(apply: boolean): string {
  return apply
    ? `-c search_path=public -c lock_timeout=${DEFAULT_LOCK_TIMEOUT}`
    : `-c search_path=public -c default_transaction_read_only=on -c lock_timeout=${DEFAULT_LOCK_TIMEOUT}`;
}

export async function pinMigrationSession(client: pg.Client, apply: boolean): Promise<void> {
  if (apply) {
    // The session pooler drops startup options, so pin the path in the session and check it,
    // mirroring the read-only branch: reviewed DDL must never run on a pooler-default path.
    await client.query('SET search_path = public');
    const { rows } = await client.query<{ search_path: string }>('SHOW search_path');
    if (rows[0]?.search_path !== 'public') {
      throw new Error('The session search path is not pinned to public');
    }
  } else {
    // The session pooler drops startup options, so set read-only in the session and check it.
    await client.query('SET default_transaction_read_only = on');
    const { rows } = await client.query<{ default_transaction_read_only: string }>(
      'SHOW default_transaction_read_only'
    );
    if (rows[0]?.default_transaction_read_only !== 'on') {
      throw new Error('The session is not read-only');
    }
  }
  await client.query(`SET lock_timeout = '${DEFAULT_LOCK_TIMEOUT}'`);
  const { rows } = await client.query<{ lock_timeout: string }>('SHOW lock_timeout');
  if (rows[0]?.lock_timeout !== DEFAULT_LOCK_TIMEOUT) {
    throw new Error(`The session lock timeout is not pinned to ${DEFAULT_LOCK_TIMEOUT}`);
  }
}

const checkout = realpathSync(fileURLToPath(new URL('../../../', import.meta.url).href));

/** `--deadline`: the end of the approved window, a UTC time. */
const deadlineSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/)
  .transform(value => Date.parse(value))
  .pipe(z.number().int());

/** `--main-url`: the repository whose `main` must carry the checkout's migration files. */
const mainUrlSchema = z.string().regex(/^(https:\/\/|\/)[^\s]+$/);

/** Automatic runs may apply an unchanged prefix when main has added later migrations. */
async function mainMigrationsMatch(
  url: string,
  timeout: number,
  local: readonly Migration[]
): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), 'uts-main-'));
  const repo = join(dir, 'git');
  const git = promisify(execFile);
  const end = Date.now() + timeout;
  const run = (args: string[]) =>
    git('git', args, {
      timeout: Math.max(1, end - Date.now()),
      env: { PATH: process.env.PATH },
    });
  try {
    await run([
      'clone',
      '--quiet',
      '--bare',
      '--depth=1',
      '--filter=blob:none',
      '--no-local',
      '--single-branch',
      '--branch=main',
      '--',
      url,
      repo,
    ]);
    const args = [`--git-dir=${repo}`, `--work-tree=${dir}`];
    const migrations = 'services/uts/migrations';
    const drizzle = 'services/uts/drizzle';
    const trees = await run([...args, 'ls-tree', '-d', '--name-only', 'HEAD', '--', drizzle]);
    await run([
      ...args,
      'restore',
      '--source=HEAD',
      '--worktree',
      '--',
      migrations,
      ...(trees.stdout.trim() === drizzle ? [drizzle] : []),
    ]);
    const main = await loadMigrations(join(dir, migrations), join(dir, drizzle));
    return local.every(
      (entry, index) => entry.name === main[index]?.name && entry.checksum === main[index].checksum
    );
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

const LEASE_LOGIN_PATTERN = /^kilo_mig_[0-9]{1,20}_[a-z0-9]{12}$/;

function pinnedConnection(url: URL): pg.ClientConfig {
  const target = readTarget();
  const isAllowedDirectUser = url.username === 'postgres' || LEASE_LOGIN_PATTERN.test(url.username);
  const poolerSuffix = `.${target.projectRef}`;
  const poolerBaseUser = url.username.endsWith(poolerSuffix)
    ? url.username.slice(0, -poolerSuffix.length)
    : null;
  const isAllowedPoolerUser =
    poolerBaseUser !== null &&
    (poolerBaseUser === 'postgres' || LEASE_LOGIN_PATTERN.test(poolerBaseUser));
  const endpointMatches =
    url.hostname === `db.${target.projectRef}.supabase.co`
      ? (url.port === '' || url.port === '5432') && isAllowedDirectUser
      : url.hostname === target.poolerHost && url.port === '5432' && isAllowedPoolerUser;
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

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(new URL(import.meta.url).href));
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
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
      throw new Error('Invalid migration approval options');
    }
    const expected = values.expect ? z.array(migrationName).parse(values.expect.split(',')) : [];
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
      options: migrateClientOptions(values.apply === true),
      connectionTimeoutMillis: 10_000,
    });
    client.on('error', () => {
      console.error('The database connection was lost. Check the ledger before retrying.');
      process.exitCode = 1;
    });
    try {
      await client.connect();
      failure = 'Could not pin the database migration session.';
      await pinMigrationSession(client, values.apply === true);
      const matchesExpected = (pending: readonly string[]): boolean => {
        for (const name of pending) console.log(`pending ${name}`);
        if (
          pending.length === expected.length &&
          pending.every((name, i) => name === expected[i])
        ) {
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
            const timeout = deadline === undefined ? 30_000 : Math.max(1, deadline - Date.now());
            if (!(await mainMigrationsMatch(mainUrl, timeout, migrations).catch(() => false))) {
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
}

if (isMainModule()) await main();
