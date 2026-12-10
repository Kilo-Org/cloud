#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';

const DEFAULT_ORIGIN = 'https://internal-read-proxy.kiloapps.io';
const TOKEN_PATTERN = /^kilo_irp_[a-z0-9-]+_[A-Za-z0-9_-]{43,}$/;

function configPath(service) {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'kilo-read', `token-${service}`);
}

export function resolveToken({ service = 'db', env = process.env } = {}) {
  const fromEnv = (env.KILO_READ_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  const file = configPath(service);
  if (existsSync(file)) {
    return readFileSync(file, 'utf8').trim();
  }
  return '';
}

export function saveToken(token, { service = 'db' } = {}) {
  const trimmed = token.trim();
  if (!TOKEN_PATTERN.test(trimmed)) {
    throw new Error('Invalid token format. Expected kilo_irp_<service>_<token>.');
  }
  const file = configPath(service);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${trimmed}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

export function formatCsvCell(value) {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/[",\n\r]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function formatCsv(columns, rows) {
  const header = columns.map(c => formatCsvCell(c.name)).join(',');
  const body = rows.map(row => row.map(formatCsvCell).join(','));
  return [header, ...body].join('\n');
}

export function formatTable(columns, rows) {
  const names = columns.map(c => c.name);
  const strRows = rows.map(r =>
    r.map(v =>
      v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v)
    )
  );
  const widths = names.map((name, i) =>
    Math.min(64, Math.max(name.length, ...strRows.map(r => (r[i] ?? '').length)))
  );
  const pad = (val, w) => (val.length > w ? `${val.slice(0, Math.max(1, w - 1))}…` : val.padEnd(w));
  const sep = widths.map(w => '-'.repeat(w)).join('-+-');
  const lines = [
    names.map((n, i) => pad(n, widths[i])).join(' | '),
    sep,
    ...strRows.map(r => r.map((v, i) => pad(v ?? '', widths[i])).join(' | ')),
  ];
  return lines.join('\n');
}

export function parseCliArgs(argv) {
  const args = [...argv];
  const command = args.shift();
  const opts = {
    service: 'db',
    format: 'table',
    origin: (process.env.KILO_READ_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, ''),
    params: [],
    maxRows: undefined,
    timeoutMs: undefined,
    file: undefined,
    sqlParts: [],
  };
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '--service') opts.service = args.shift() ?? 'db';
    else if (arg === '--json') opts.format = 'json';
    else if (arg === '--csv') opts.format = 'csv';
    else if (arg === '--table') opts.format = 'table';
    else if (arg === '--origin') opts.origin = (args.shift() ?? DEFAULT_ORIGIN).replace(/\/+$/, '');
    else if (arg === '--param' || arg === '-p') opts.params.push(args.shift() ?? '');
    else if (arg === '--max-rows') opts.maxRows = Number(args.shift());
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(args.shift());
    else if (arg === '-f' || arg === '--file') opts.file = args.shift();
    else opts.sqlParts.push(arg);
  }
  return { command, opts };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function runLogin(opts) {
  let token = '';
  if (!process.stdin.isTTY) {
    token = (await readStdin()).trim();
  } else {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      token = (await rl.question(`Paste internal-read-proxy token (${opts.service}): `)).trim();
    } finally {
      rl.close();
    }
  }
  const saved = saveToken(token, { service: opts.service });
  process.stderr.write(`Saved ${opts.service} token to ${saved} (mode 0600).\n`);
}

async function runQuery(kind, opts, fetchImpl = fetch) {
  const token = resolveToken({ service: opts.service });
  if (!token) {
    throw new Error(
      `No token found for service "${opts.service}". Run "kilo-read login --service ${opts.service}" or set KILO_READ_TOKEN.`
    );
  }
  let sql = opts.sqlParts.join(' ').trim();
  if (opts.file) {
    sql = readFileSync(opts.file, 'utf8').trim();
  } else if (!sql && !process.stdin.isTTY) {
    sql = (await readStdin()).trim();
  }
  if (!sql) {
    throw new Error(`SQL query is required. Usage: kilo-read ${kind} "SELECT 1"`);
  }

  const path = kind === 'explain' ? '/v1/db/explain' : '/v1/db/query';
  const payload = {
    sql,
    ...(opts.params.length > 0 ? { params: opts.params } : {}),
    ...(kind === 'sql' && Number.isFinite(opts.maxRows) ? { maxRows: opts.maxRows } : {}),
    ...(Number.isFinite(opts.timeoutMs) ? { timeoutMs: opts.timeoutMs } : {}),
  };

  const res = await fetchImpl(`${opts.origin}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': 'kilo-read-cli/1.0',
    },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({ status: 'invalid_response' }));
  if (!res.ok || body.status !== 'ok') {
    const detail = body.message || body.reason || body.status || `HTTP ${res.status}`;
    throw new Error(`Request failed (${res.status}): ${detail}`);
  }

  if (kind === 'explain') {
    process.stdout.write(`${JSON.stringify(body.plan, null, 2)}\n`);
    return;
  }

  if (opts.format === 'json') {
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
  } else if (opts.format === 'csv') {
    process.stdout.write(`${formatCsv(body.columns, body.rows)}\n`);
  } else {
    process.stdout.write(`${formatTable(body.columns, body.rows)}\n`);
  }
  if (body.truncated) {
    process.stderr.write(`(truncated at ${body.rowCount} rows; ${body.durationMs}ms)\n`);
  }
}

export async function main(argv = process.argv.slice(2), fetchImpl = fetch) {
  const { command, opts } = parseCliArgs(argv);
  if (!command || command === '-h' || command === '--help') {
    process.stderr.write(
      [
        'Usage:',
        '  kilo-read login [--service db]',
        '  kilo-read sql "SELECT ..." [--param v ...] [--table|--json|--csv] [--max-rows N] [--timeout-ms N]',
        '  kilo-read sql -f query.sql [--json|--csv]',
        '  kilo-read explain "SELECT ..." [--param v ...]',
      ].join('\n') + '\n'
    );
    return;
  }
  if (command === 'login') {
    await runLogin(opts);
    return;
  }
  if (command === 'sql' || command === 'explain') {
    await runQuery(command, opts, fetchImpl);
    return;
  }
  throw new Error(`Unknown command "${command}". Run "kilo-read --help".`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
