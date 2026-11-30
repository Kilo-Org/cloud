#!/usr/bin/env node
// Exports an organization's daily usage, including all of its sub-organizations,
// as CSV. Each UTC hour is queried separately so that no single query scans more
// than an hour of `microdollar_usage`, then the hours are summed into days.
//
// Usage:
//   DATABASE_URL='postgres://...' node scripts/org-usage-daily.mjs \
//     --org <parent organization uuid> --since 2026-11-24 [--until 2026-12-01] \
//     [--out org-usage-daily.csv] [--concurrency 4] [--statement-timeout 120] \
//     [--retries 3] [--no-cache]
//
// Requires `psql` on PATH. Every query runs in a read-only transaction.
// `--since` is inclusive and `--until` is exclusive; both are UTC and default to
// whole hours. `--until` defaults to the end of the current hour.
//
// Columns: date, suborg_name, user_email, requested_model, project,
// is_user_byok, cost_usd, tokens_millions, requests. BYOK requests are not
// charged by Kilo, so their `cost_usd` is the market cost. Tokens are input plus
// output tokens, matching the app's usage totals.
//
// Completed hours are cached in `<out>.chunks/`, so a rerun only queries hours
// that are missing or failed. The current, incomplete hour is never cached.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const HOUR_MS = 3_600_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CSV_HEADER = [
  'date',
  'suborg_name',
  'user_email',
  'requested_model',
  'project',
  'is_user_byok',
  'cost_usd',
  'tokens_millions',
  'requests',
];

function parseUtc(value, flag) {
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`${flag} must be a date or ISO timestamp`);
  return ms;
}

const floorHour = ms => Math.floor(ms / HOUR_MS) * HOUR_MS;

function positiveInt(value, flag) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a positive integer`);
  return n;
}

export function parseOptions(argv, nowMs) {
  const { values } = parseArgs({
    args: argv,
    options: {
      org: { type: 'string' },
      since: { type: 'string' },
      until: { type: 'string' },
      out: { type: 'string', default: 'org-usage-daily.csv' },
      concurrency: { type: 'string', default: '4' },
      'statement-timeout': { type: 'string', default: '120' },
      retries: { type: 'string', default: '3' },
      'no-cache': { type: 'boolean', default: false },
    },
  });
  if (!values.org || !UUID_RE.test(values.org)) {
    throw new Error('--org must be an organization uuid');
  }
  if (!values.since) throw new Error('--since is required');
  const since = floorHour(parseUtc(values.since, '--since'));
  const until = values.until
    ? floorHour(parseUtc(values.until, '--until'))
    : floorHour(nowMs) + HOUR_MS;
  if (until <= since) throw new Error('--until must be after --since');
  return {
    org: values.org.toLowerCase(),
    since,
    until,
    out: values.out,
    concurrency: positiveInt(values.concurrency, '--concurrency'),
    statementTimeoutSeconds: positiveInt(values['statement-timeout'], '--statement-timeout'),
    retries: positiveInt(values.retries, '--retries'),
    cacheDir: values['no-cache'] ? null : `${values.out}.chunks`,
  };
}

export function hourStarts(since, until) {
  const hours = [];
  for (let h = since; h < until; h += HOUR_MS) hours.push(h);
  return hours;
}

export const sqlLiteral = value => `'${String(value).replaceAll("'", "''")}'`;

export function orgsSql(orgId) {
  return `SELECT id, name FROM organizations
    WHERE id = ${sqlLiteral(orgId)} OR parent_organization_id = ${sqlLiteral(orgId)}`;
}

export function chunkSql(orgIds, fromMs, toMs) {
  const orgArray = `ARRAY[${orgIds.map(sqlLiteral).join(',')}]::uuid[]`;
  return `SELECT
      mu.organization_id AS org_id,
      mu.kilo_user_id AS user_id,
      mu.requested_model AS model,
      mu.project_id AS project,
      COALESCE(meta.is_user_byok, false) AS byok,
      SUM(CASE WHEN meta.is_user_byok THEN COALESCE(meta.market_cost, 0) ELSE mu.cost END)::text AS cost,
      SUM(mu.input_tokens + mu.output_tokens)::text AS tokens,
      COUNT(*)::text AS requests,
      COUNT(*) FILTER (WHERE meta.is_user_byok AND meta.market_cost IS NULL)::text AS missing_market_cost
    FROM microdollar_usage mu
    LEFT JOIN microdollar_usage_metadata meta ON meta.id = mu.id
    WHERE mu.organization_id = ANY(${orgArray})
      AND mu.created_at >= ${sqlLiteral(new Date(fromMs).toISOString())}
      AND mu.created_at < ${sqlLiteral(new Date(toMs).toISOString())}
    GROUP BY 1, 2, 3, 4, 5`;
}

export function usersSql(userIds) {
  return `SELECT id, google_user_email FROM kilocode_users
    WHERE id IN (${userIds.map(sqlLiteral).join(',')})`;
}

/** Sums hourly chunk rows into one entry per UTC day and dimension tuple. */
export function sumDaily(chunks) {
  const daily = new Map();
  let missingMarketCost = 0n;
  for (const [hourMs, rows] of chunks) {
    const date = new Date(hourMs).toISOString().slice(0, 10);
    for (const r of rows) {
      const key = JSON.stringify([date, r.org_id, r.user_id, r.model, r.project, r.byok]);
      const entry = daily.get(key) ?? {
        date,
        orgId: r.org_id,
        userId: r.user_id,
        model: r.model,
        project: r.project,
        byok: r.byok,
        cost: 0n,
        tokens: 0n,
        requests: 0n,
      };
      entry.cost += BigInt(r.cost);
      entry.tokens += BigInt(r.tokens);
      entry.requests += BigInt(r.requests);
      missingMarketCost += BigInt(r.missing_market_cost);
      daily.set(key, entry);
    }
  }
  return { entries: [...daily.values()], missingMarketCost };
}

/** Formats an integer count of millionths, such as microdollars, as a decimal. */
export function formatMillionths(value) {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const fraction = (abs % 1_000_000n).toString().padStart(6, '0');
  return `${negative ? '-' : ''}${abs / 1_000_000n}.${fraction}`;
}

export function csvCell(value) {
  const s = value == null ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export function toCsv(entries, orgNames, emails) {
  const rows = entries
    .map(e => [
      e.date,
      orgNames.get(e.orgId) ?? e.orgId,
      emails.get(e.userId) ?? e.userId,
      e.model,
      e.project,
      e.byok,
      formatMillionths(e.cost),
      formatMillionths(e.tokens),
      e.requests,
    ])
    .sort((a, b) => {
      for (let i = 0; i < 6; i++) {
        const c = String(a[i] ?? '').localeCompare(String(b[i] ?? ''));
        if (c !== 0) return c;
      }
      return 0;
    });
  return [CSV_HEADER, ...rows].map(row => row.map(csvCell).join(',')).join('\n') + '\n';
}

/**
 * Builds the psql invocation. The password moves from the connection string to
 * PGPASSWORD so it does not appear in the process list.
 */
export function psqlInvocation(databaseUrl, sql, statementTimeoutSeconds) {
  const url = new URL(databaseUrl);
  const password = decodeURIComponent(url.password);
  url.password = '';
  const wrapped = `SELECT COALESCE(json_agg(t), '[]'::json)::text FROM (${sql}) t`;
  const args = [
    '-X',
    '-q',
    '-A',
    '-t',
    '-v',
    'ON_ERROR_STOP=1',
    '-d',
    url.toString(),
    '-c',
    'BEGIN TRANSACTION READ ONLY',
    '-c',
    `SET LOCAL statement_timeout = '${statementTimeoutSeconds}s'`,
    '-c',
    wrapped,
    '-c',
    'COMMIT',
  ];
  const env = { ...process.env };
  if (password) env.PGPASSWORD = password;
  return { args, env };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const now = Date.now();
  const options = parseOptions(process.argv.slice(2), now);

  async function queryJson(sql) {
    const { args, env } = psqlInvocation(databaseUrl, sql, options.statementTimeoutSeconds);
    const { stdout } = await execFileAsync('psql', args, { env, maxBuffer: 1 << 30 });
    return JSON.parse(stdout.trim());
  }

  async function withRetries(label, fn) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (error) {
        const message = String(error.stderr || error.message || error)
          .trim()
          .slice(0, 300);
        if (attempt >= options.retries) throw new Error(`${label}: ${message}`);
        console.error(`${label}: attempt ${attempt} failed, retrying: ${message}`);
        await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
      }
    }
  }

  const orgs = await withRetries('organizations', () => queryJson(orgsSql(options.org)));
  if (orgs.length === 0) throw new Error(`No organization ${options.org}`);
  const orgNames = new Map(orgs.map(o => [o.id, o.name]));
  const orgIds = orgs.map(o => o.id);
  console.error(`${orgs.length} organizations (parent and sub-organizations)`);

  if (options.cacheDir) await mkdir(options.cacheDir, { recursive: true });
  const cachePath = h =>
    `${options.cacheDir}/${options.org}_${new Date(h).toISOString().slice(0, 13)}.json`;

  async function loadHour(h) {
    const cacheFile = options.cacheDir ? cachePath(h) : null;
    if (cacheFile && existsSync(cacheFile)) return JSON.parse(await readFile(cacheFile, 'utf8'));
    const rows = await withRetries(new Date(h).toISOString(), () =>
      queryJson(chunkSql(orgIds, h, h + HOUR_MS))
    );
    if (cacheFile && h + HOUR_MS <= now) await writeFile(cacheFile, JSON.stringify(rows));
    return rows;
  }

  const hours = hourStarts(options.since, options.until);
  const chunks = new Map();
  const failed = [];
  let next = 0;
  let done = 0;
  async function worker() {
    while (next < hours.length) {
      const h = hours[next++];
      try {
        chunks.set(h, await loadHour(h));
      } catch (error) {
        failed.push(h);
        console.error(error.message);
      }
      done++;
      if (done % 24 === 0 || done === hours.length) console.error(`${done}/${hours.length} hours`);
    }
  }
  await Promise.all(Array.from({ length: options.concurrency }, worker));

  const { entries, missingMarketCost } = sumDaily(chunks);
  const userIds = [...new Set(entries.map(e => e.userId))];
  const emails = new Map();
  for (let i = 0; i < userIds.length; i += 500) {
    const batch = userIds.slice(i, i + 500);
    const rows = await withRetries('users', () => queryJson(usersSql(batch)));
    for (const r of rows) emails.set(r.id, r.google_user_email);
  }

  await writeFile(options.out, toCsv(entries, orgNames, emails));
  console.error(`Wrote ${entries.length} rows to ${options.out}`);
  if (missingMarketCost > 0n) {
    console.error(`Warning: ${missingMarketCost} BYOK requests had no market_cost and count as $0`);
  }
  if (failed.length > 0) {
    const list = failed
      .sort((a, b) => a - b)
      .map(h => new Date(h).toISOString())
      .join(', ');
    console.error(`Incomplete: ${failed.length} hours failed (${list}). Rerun to fill them in.`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}
