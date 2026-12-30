// Recreate a disposable loopback CI Postgres database for the session-sync
// account suite and the auto-routing manual request label suite. Only loopback
// servers are accepted so the helper never drops a database outside the
// job-private CI service.

import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const DATABASE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
export const MAINTENANCE_DATABASE = 'template1';

function fail(message) {
  return new Error(`prepare postgres: ${message}`);
}

function decodeUrlPart(value, label) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw fail(`invalid ${label} encoding in POSTGRES_URL`);
  }
}

export function validateDatabaseName(name) {
  if (typeof name !== 'string' || !DATABASE_NAME.test(name)) {
    throw fail(`invalid database name: ${JSON.stringify(name)}`);
  }
  if (name.startsWith('template')) {
    throw fail(`refusing to modify template database ${name}`);
  }
  return name;
}

export function parseLoopbackPostgresUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw fail('POSTGRES_URL is required');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw fail('POSTGRES_URL is not a valid URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw fail('POSTGRES_URL must use postgres:// or postgresql://');
  }
  if (url.search || url.hash) {
    throw fail('POSTGRES_URL must not include query parameters or a fragment');
  }
  const host = decodeUrlPart(url.hostname, 'host').toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw fail(`refusing non-loopback host ${JSON.stringify(host)}`);
  }
  const user = decodeUrlPart(url.username, 'user');
  if (!user) throw fail('POSTGRES_URL must name a user');
  const database = decodeUrlPart(url.pathname.replace(/^\//, ''), 'database');
  if (!DATABASE_NAME.test(database)) {
    throw fail(`invalid database name in POSTGRES_URL: ${JSON.stringify(database)}`);
  }
  const port = url.port ? Number(url.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw fail('invalid port in POSTGRES_URL');
  }
  return {
    host: host === '[::1]' ? '::1' : host,
    port,
    user,
    password: decodeUrlPart(url.password, 'password'),
    database,
  };
}

export function parseOperation(argv) {
  const [operation, first, second, ...rest] = argv;
  if (rest.length > 0) throw fail('too many arguments');
  if (operation === 'reset') {
    if (second !== undefined) throw fail('reset takes one database name');
    return { operation, target: validateDatabaseName(first) };
  }
  if (operation === 'clone') {
    if (first === undefined || second === undefined) {
      throw fail('clone takes source and target database names');
    }
    const source = validateDatabaseName(first);
    const target = validateDatabaseName(second);
    if (source === target) throw fail('clone source and target must differ');
    return { operation, source, target };
  }
  throw fail(`unknown operation ${JSON.stringify(operation)}`);
}

function quoteIdentifier(name) {
  return `"${validateDatabaseName(name).replaceAll('"', '""')}"`;
}

async function waitForNoBackends(client, database) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await client.query(
      `SELECT pg_terminate_backend(pid)
         FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [database]
    );
    const { rowCount } = await client.query(
      'SELECT 1 FROM pg_stat_activity WHERE datname = $1 LIMIT 1',
      [database]
    );
    if (!rowCount) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw fail(`source database ${database} still has active connections`);
}

async function execute(config, plan) {
  const require = createRequire(new URL('../../packages/db/package.json', import.meta.url));
  const { Client } = require('pg');
  const client = new Client({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: MAINTENANCE_DATABASE,
    ssl: false,
  });
  await client.connect();
  try {
    const target = quoteIdentifier(plan.target);
    await client.query(`DROP DATABASE IF EXISTS ${target} WITH (FORCE)`);
    if (plan.operation === 'reset') {
      // The maintenance connection stays on template1, so copy template0.
      await client.query(`CREATE DATABASE ${target} TEMPLATE template0`);
      return;
    }
    const source = quoteIdentifier(plan.source);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await waitForNoBackends(client, plan.source);
      try {
        await client.query(`CREATE DATABASE ${target} TEMPLATE ${source}`);
        return;
      } catch (error) {
        if (error?.code !== '55006' || attempt === 9) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  } finally {
    await client.end();
  }
}

async function main() {
  const plan = parseOperation(process.argv.slice(2));
  const config = parseLoopbackPostgresUrl(process.env.POSTGRES_URL);
  await execute(config, plan);
  process.stdout.write(
    `prepare postgres: ${plan.operation} ${plan.target}${
      plan.source ? ` from ${plan.source}` : ''
    }\n`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
