// Executes the browser ACL proof's psql scripts against Native CI's ephemeral
// Postgres sidecar with the psql session and meta-command semantics the Docker
// proof uses. Docker and sudo are never invoked in this mode.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const DOLLAR_TAG_RE = /^\$([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/u;
const META_RE = /^\s*\\([A-Za-z]+)(?:\s+(.*))?$/;
const GSET_RE = /^(.*?)\s*\\gset\s*$/;

function error(message) {
  return new Error(message);
}

function decodeUrlPart(value, label) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw error(`DATABASE_URL has invalid ${label} encoding`);
  }
}

export function parseSidecarUrl(raw) {
  if (typeof raw !== 'string' || raw === '') throw error('DATABASE_URL is required');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw error('DATABASE_URL is not a valid URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw error('DATABASE_URL must use postgres:// or postgresql://');
  }
  if (url.search !== '') {
    throw error('DATABASE_URL must not include query parameters');
  }
  const hostname = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw error(`DATABASE_URL must target a loopback sidecar, got ${JSON.stringify(hostname)}`);
  }
  const port = url.port === '' ? 5432 : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw error('DATABASE_URL has an invalid port');
  }
  const user = decodeUrlPart(url.username, 'user');
  if (user !== 'postgres') {
    throw error('DATABASE_URL must use the postgres sidecar role');
  }
  const database = decodeUrlPart(url.pathname.replace(/^\//, ''), 'database');
  if (database !== 'postgres') {
    throw error('DATABASE_URL must target the postgres database');
  }
  return {
    host: hostname.replace(/^\[|\]$/g, ''),
    port,
    user,
    password: decodeUrlPart(url.password, 'password'),
    database,
  };
}

function loadPg() {
  try {
    const require = createRequire(new URL('../../../../packages/db/package.json', import.meta.url));
    return require('pg');
  } catch (cause) {
    throw error(
      `cannot load pg from packages/db: ${cause instanceof Error ? cause.message : String(cause)}`
    );
  }
}

function skipLineComment(text, index) {
  let cursor = index + 2;
  while (cursor < text.length && text[cursor] !== '\n') cursor += 1;
  return cursor;
}

function skipBlockComment(text, index) {
  let cursor = index + 2;
  let depth = 1;
  while (cursor < text.length && depth > 0) {
    if (text[cursor] === '/' && text[cursor + 1] === '*') {
      depth += 1;
      cursor += 2;
    } else if (text[cursor] === '*' && text[cursor + 1] === '/') {
      depth -= 1;
      cursor += 2;
    } else {
      cursor += 1;
    }
  }
  if (depth > 0) throw error('unterminated /* comment');
  return cursor;
}

function skipDollarQuoted(text, index) {
  const match = DOLLAR_TAG_RE.exec(text.slice(index));
  if (!match) return index + 1;
  const tag = match[0];
  const end = text.indexOf(tag, index + tag.length);
  return end === -1 ? text.length : end + tag.length;
}

function skipQuoted(text, index, quote) {
  let cursor = index + 1;
  while (cursor < text.length) {
    if (text[cursor] === quote) {
      if (text[cursor + 1] === quote) {
        cursor += 2;
        continue;
      }
      return cursor + 1;
    }
    cursor += 1;
  }
  return text.length;
}

function skipSingleQuoted(text, index) {
  const prefix = index > 0 ? text[index - 1] : '';
  const beforePrefix = index > 1 ? text[index - 2] : '';
  const escapeString = (prefix === 'E' || prefix === 'e') && !/[A-Za-z0-9_$]/u.test(beforePrefix);
  let cursor = index + 1;
  while (cursor < text.length) {
    if (escapeString && text[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    if (text[cursor] === "'") {
      if (text[cursor + 1] === "'") {
        cursor += 2;
        continue;
      }
      return cursor + 1;
    }
    cursor += 1;
  }
  return text.length;
}

function hasSql(text) {
  let cursor = 0;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (/\s/u.test(ch)) {
      cursor += 1;
      continue;
    }
    if (ch === '-' && text[cursor + 1] === '-') {
      cursor = skipLineComment(text, cursor);
      continue;
    }
    if (ch === '/' && text[cursor + 1] === '*') {
      cursor = skipBlockComment(text, cursor);
      continue;
    }
    if (ch === ';') {
      cursor += 1;
      continue;
    }
    return true;
  }
  return false;
}

function splitStatements(text) {
  const statements = [];
  let start = 0;
  let cursor = 0;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === '-' && text[cursor + 1] === '-') {
      cursor = skipLineComment(text, cursor);
      continue;
    }
    if (ch === '/' && text[cursor + 1] === '*') {
      cursor = skipBlockComment(text, cursor);
      continue;
    }
    if (ch === '$') {
      cursor = skipDollarQuoted(text, cursor);
      continue;
    }
    if (ch === "'") {
      cursor = skipSingleQuoted(text, cursor);
      continue;
    }
    if (ch === '"') {
      cursor = skipQuoted(text, cursor, '"');
      continue;
    }
    if (ch === ';') {
      const statement = text.slice(start, cursor + 1).trim();
      if (hasSql(statement)) statements.push(statement);
      start = cursor + 1;
    }
    cursor += 1;
  }
  const rest = text.slice(start);
  return { statements, rest: hasSql(rest) ? rest.trim() : '' };
}

function formatValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 't' : 'f';
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return `{${value.map(formatValue).join(',')}}`;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function printRows(result) {
  if (!result || !Array.isArray(result.rows) || result.rows.length === 0) return;
  for (const row of result.rows) {
    process.stdout.write(`${Object.values(row).map(formatValue).join('|')}\n`);
  }
}

async function flushSql(client, buffer) {
  if (!hasSql(buffer)) return;
  const { statements, rest } = splitStatements(buffer);
  if (rest !== '') throw error(`unterminated SQL statement: ${rest.slice(0, 120)}`);
  for (const statement of statements) {
    printRows(await client.query(statement));
  }
}

async function runGset(client, buffer, vars) {
  const { statements, rest } = splitStatements(buffer);
  const queries = [...statements];
  if (rest !== '') queries.push(rest);
  if (queries.length === 0) throw error('\\gset requires a query');
  let result = null;
  for (let index = 0; index < queries.length; index += 1) {
    result = await client.query(queries[index]);
    if (index !== queries.length - 1) printRows(result);
  }
  if (!result || !Array.isArray(result.rows)) {
    throw error('\\gset query returned no rows');
  }
  if (result.rows.length === 0) throw error('\\gset query returned no rows');
  if (result.rows.length !== 1) throw error('more than one row returned for \\gset');
  const row = result.rows[0];
  for (const field of result.fields ?? []) {
    vars.set(field.name, formatValue(row[field.name]));
  }
}

function evaluateIf(expression, vars) {
  const trimmed = expression.trim();
  const reference = /^:([A-Za-z_][A-Za-z0-9_]*)$/u.exec(trimmed);
  if (!reference && trimmed.startsWith(':')) {
    throw error(`unsupported \\if expression ${JSON.stringify(trimmed)}`);
  }
  const value = reference ? (vars.get(reference[1]) ?? '') : trimmed;
  const normalized = value.trim().toLowerCase();
  if (['t', 'true', '1', 'on', 'yes', 'y'].includes(normalized)) return true;
  if (['', 'f', 'false', '0', 'off', 'no', 'n'].includes(normalized)) return false;
  throw error(`unsupported \\if value ${JSON.stringify(value)}`);
}

export async function executeFile(client, filePath, vars) {
  const source = readFileSync(filePath, 'utf8');
  let buffer = '';
  const conditions = [];
  let active = true;
  const flush = async () => {
    if (hasSql(buffer)) await flushSql(client, buffer);
    buffer = '';
  };
  for (const line of source.split('\n')) {
    const meta = META_RE.exec(line);
    if (meta) {
      const command = meta[1];
      const argument = (meta[2] ?? '').trim();
      if (command === 'if') {
        if (!active) {
          conditions.push(false);
          continue;
        }
        await flush();
        conditions.push(active);
        active = active && evaluateIf(argument, vars);
        continue;
      }
      if (command === 'endif') {
        if (conditions.length === 0) throw error(`${filePath}: \\endif without \\if`);
        active = conditions.pop();
        continue;
      }
      if (command === 'else' || command === 'elif') {
        throw error(`${filePath}: unsupported psql meta-command \\${command}`);
      }
      if (!active) continue;
      if (command === 'i' || command === 'ir') {
        await flush();
        if (argument === '') throw error(`${filePath}: \\${command} requires a path`);
        const includePath =
          command === 'ir' ? resolve(dirname(filePath), argument) : resolve(argument);
        await executeFile(client, includePath, vars);
        continue;
      }
      if (command === 'echo') {
        await flush();
        process.stdout.write(`${argument}\n`);
        continue;
      }
      throw error(`${filePath}: unsupported psql meta-command \\${command}`);
    }
    if (!active) continue;
    const gset = GSET_RE.exec(line);
    if (gset) {
      buffer += `${gset[1]}\n`;
      await runGset(client, buffer, vars);
      buffer = '';
      continue;
    }
    buffer += `${line}\n`;
  }
  if (conditions.length !== 0) throw error(`${filePath}: unterminated \\if`);
  await flush();
}

export async function runFiles({ Client, config, files }) {
  for (const filePath of files) {
    const client = new Client(config);
    try {
      await client.connect();
      const versionResult = await client.query(
        "SELECT current_setting('server_version_num')::int AS version"
      );
      const version = Number(versionResult.rows[0]?.version ?? 0);
      if (!Number.isInteger(version) || version < 160000) {
        throw error(
          `sidecar PostgreSQL must be 16 or newer, got ${String(versionResult.rows[0]?.version)}`
        );
      }
      const vars = new Map();
      await executeFile(client, resolve(filePath), vars);
    } finally {
      await client.end().catch(() => undefined);
    }
  }
}

async function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) throw error('usage: run-sidecar-sql.mjs <script.sql> [...]');
  const config = parseSidecarUrl(process.env.DATABASE_URL);
  const { Client } = loadPg();
  await runFiles({ Client, config, files });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(cause => {
    process.stderr.write(
      `browser-acl sidecar: ${cause instanceof Error ? cause.message : String(cause)}\n`
    );
    process.exitCode = 1;
  });
}
