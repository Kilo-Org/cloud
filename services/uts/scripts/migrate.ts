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
import { userInfo } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { operatorClientConfig } from './connection.ts';
import { applyMigrations, loadMigrations, readAppliedPrefixLength } from './migrator.ts';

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
  const checkout = realpathSync(fileURLToPath(new URL('../../../', import.meta.url).href));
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
    },
  });
  if (values.status ? values.expect !== undefined || values.apply : values.expect === undefined) {
    throw new Error('Use --status alone or supply --expect with optional --apply');
  }
  const expected = values.expect ? values.expect.split(',') : [];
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
      const run = await applyMigrations(client, migrations, matchesExpected);
      for (const name of run.applied) console.log(`applied ${name}`);
    }
  } finally {
    await client.end();
  }
} catch {
  console.error(failure);
  process.exitCode = 1;
}
