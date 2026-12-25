import pg from 'pg';
import { z } from 'zod';
import { isLoopbackHost } from './connection.ts';
import { LOCAL_ADMIN_DATABASE, LOCAL_ADMIN_PASSWORD, LOCAL_ADMIN_USER } from './local-postgres.ts';

/**
 * Creates the local identity-store admin login and `uts` database on a loopback Postgres server.
 * CI runs it against the warm host's tmpfs Postgres 17 sidecar or the pinned service container.
 */

const url = new URL(z.url({ protocol: /^postgres(ql)?$/ }).parse(process.env.UTS_PG_BOOTSTRAP_URL));
if (!isLoopbackHost(url)) {
  throw new Error(`UTS_PG_BOOTSTRAP_URL must name a loopback host, not ${url.hostname}`);
}
if (url.search !== '') {
  throw new Error('UTS_PG_BOOTSTRAP_URL must not carry query parameters');
}
if (url.password === '') {
  throw new Error('UTS_PG_BOOTSTRAP_URL needs the bootstrap login password');
}

const client = new pg.Client({ connectionString: url.toString(), ssl: false });
await client.connect();
try {
  const role = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [LOCAL_ADMIN_USER]);
  if (role.rowCount === 0) {
    await client.query(
      `CREATE ROLE ${pg.escapeIdentifier(LOCAL_ADMIN_USER)} LOGIN CREATEROLE CREATEDB PASSWORD ${pg.escapeLiteral(LOCAL_ADMIN_PASSWORD)}`
    );
  }
  const database = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
    LOCAL_ADMIN_DATABASE,
  ]);
  if (database.rowCount === 0) {
    await client.query(
      `CREATE DATABASE ${pg.escapeIdentifier(LOCAL_ADMIN_DATABASE)} OWNER ${pg.escapeIdentifier(LOCAL_ADMIN_USER)}`
    );
  }
  // The warm sidecar starts with trust authentication; the suite proves logins need their
  // passwords, so switch TCP connections to SCRAM before reloading the running server.
  if (url.username === '') {
    throw new Error('UTS_PG_BOOTSTRAP_URL needs the bootstrap login name');
  }
  await client.query(
    `ALTER ROLE ${pg.escapeIdentifier(decodeURIComponent(url.username))} PASSWORD ${pg.escapeLiteral(decodeURIComponent(url.password))}`
  );
  const hba = await client.query<{ hba_file: string }>(
    "SELECT current_setting('hba_file') AS hba_file"
  );
  const hbaFile = hba.rows[0]?.hba_file;
  if (!hbaFile?.startsWith('/')) {
    throw new Error(`Unexpected pg_hba.conf path: ${String(hbaFile)}`);
  }
  const lines = [
    'local all all trust',
    'host all all 127.0.0.1/32 scram-sha-256',
    'host all all ::1/128 scram-sha-256',
    'host all all all scram-sha-256',
    'local replication all trust',
    'host replication all 127.0.0.1/32 scram-sha-256',
    'host replication all ::1/128 scram-sha-256',
    'host replication all all scram-sha-256',
  ];
  const values = lines.map(line => pg.escapeLiteral(line)).join(', ');
  await client.query(
    `COPY (SELECT line FROM unnest(ARRAY[${values}]::text[]) AS line) TO ${pg.escapeLiteral(hbaFile)}`
  );
  const reloaded = await client.query<{ reloaded: boolean }>('SELECT pg_reload_conf() AS reloaded');
  if (reloaded.rows[0]?.reloaded !== true) {
    throw new Error('PostgreSQL did not reload pg_hba.conf');
  }
  const errors = await client.query<{ errors: number }>(
    'SELECT count(*)::int AS errors FROM pg_hba_file_rules WHERE error IS NOT NULL'
  );
  if ((errors.rows[0]?.errors ?? 0) !== 0) {
    throw new Error('PostgreSQL reported errors in pg_hba.conf');
  }
} finally {
  await client.end();
}
