import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serviceRoot } from './repo';

/**
 * Lint guard for the operator-run SQL in `services/sts/sql`: these scripts run as `postgres`
 * on databases whose `public` schema app roles and migration leases can write, so every
 * transaction must pin name resolution to `pg_catalog` before it resolves a single call, and
 * no helper function may let a session temp object shadow a catalog name. The behavioural
 * proof that the pinned scripts still run lives in the PG fixture suites that execute them
 * (`db-migration-lease-pg17.test.ts`, `internal-read-proxy-role.test.ts`).
 */
const OPERATOR_SCRIPTS = [
  'harden-runtime-db-roles.sql',
  'restrict-usage-view.sql',
  'setup-internal-read-proxy.sql',
  'setup-lease-issuer-app.sql',
  'setup-lease-issuer-uts.sql',
  'browser-acl/browser-acl-matrix.sql',
] as const;

const SHARED_SECURITY_PREAMBLE = 'setup-security-preamble.sql';

const ALL_SQL = [
  SHARED_SECURITY_PREAMBLE,
  ...OPERATOR_SCRIPTS,
  'browser-acl/browser-acl-upgrade.sql',
  'browser-acl/browser-materialized-view-allowlist.sql',
  'browser-acl/browser-protected-relations.sql',
] as const;

const LOGGING_SETTINGS = [
  'log_statement',
  'log_min_duration_statement',
  'log_min_duration_sample',
  'log_parameter_max_length_on_error',
  'pg_stat_statements.track',
  'debug_print_parse',
  'debug_print_rewritten',
  'debug_print_plan',
  'auto_explain.log_min_duration',
  'pgaudit.log',
] as const;

const SECURITY_PREAMBLE_CALLERS = [
  ['setup-lease-issuer-app.sql', 'KILO_LEASE_ISSUER_PASSWORD'],
  ['setup-lease-issuer-uts.sql', 'KILO_LEASE_ISSUER_PASSWORD'],
  ['setup-internal-read-proxy.sql', 'KILO_INTERNAL_READ_PROXY_PASSWORD'],
] as const;

function linesOf(name: string): string[] {
  return readFileSync(join(serviceRoot, 'sql', name), 'utf8').split('\n');
}

function maskedSql(sql: string, includeDollarQuoted = true): string {
  let clauses = '';
  let index = 0;
  while (index < sql.length) {
    const char = sql[index];
    if (char === '-' && sql[index + 1] === '-') {
      const newline = sql.indexOf('\n', index);
      if (newline === -1) break;
      clauses += '\n';
      index = newline + 1;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      const close = sql.indexOf('*/', index + 2);
      if (close === -1) break;
      clauses += ' ';
      index = close + 2;
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      index++;
      while (index < sql.length) {
        if (sql[index] === quote && sql[index + 1] === quote) index += 2;
        else if (sql[index] === quote) {
          index++;
          break;
        } else index++;
      }
      clauses += ' ';
      continue;
    }
    if (char === '$') {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(index))?.[0];
      if (tag) {
        const close = sql.indexOf(tag, index + tag.length);
        if (close === -1) break;
        clauses += includeDollarQuoted
          ? ` ${maskedSql(sql.slice(index + tag.length, close))} `
          : ' ';
        index = close + tag.length;
        continue;
      }
    }
    clauses += char;
    index++;
  }
  return clauses;
}

function statementOutsideBodies(sql: string): string {
  const clauses = maskedSql(sql, false);
  const terminator = clauses.indexOf(';');
  return terminator === -1 ? clauses : clauses.slice(0, terminator);
}

function searchPathPins(clauses: string): string[] {
  return [
    ...clauses.matchAll(
      /\bSET(?:\s+LOCAL)?\s+search_path\s*=\s*([\s\S]*?)(?=\s*;|\s+AS\b|\s+SET\b|$)/gi
    ),
  ].map(match =>
    (match[1] ?? '')
      .split(',')
      .map(part => part.trim())
      .join(', ')
  );
}

const PGSODIUM_ALLOWLIST_SCRIPTS = [
  'harden-runtime-db-roles.sql',
  'setup-internal-read-proxy.sql',
  'setup-lease-issuer-app.sql',
  'setup-lease-issuer-uts.sql',
] as const;

const PGSODIUM_READ_ONLY_READERS = [
  'pgsodium.get_key_by_id(uuid)',
  'pgsodium.get_key_by_name(text)',
  'pgsodium.get_named_keys(text)',
] as const;

const PGSODIUM_WRITE_CAPABLE = [
  'pgsodium.create_key',
  'pgsodium.disable_security_label_trigger',
  'pgsodium.enable_security_label_trigger',
  'pgsodium.mask_role',
  'pgsodium.update_mask',
] as const;

describe('operator SQL pgsodium SECURITY DEFINER allowlist', () => {
  it.each(PGSODIUM_ALLOWLIST_SCRIPTS)(
    '%s pins only the three read-only pgsodium metadata readers',
    name => {
      const sql = readFileSync(join(serviceRoot, 'sql', name), 'utf8');
      const pinned = [...sql.matchAll(/'(pgsodium\.[^']+)'/g)].map(match => match[1]).sort();
      expect(pinned).toEqual([...PGSODIUM_READ_ONLY_READERS].sort());
      for (const writeCapable of PGSODIUM_WRITE_CAPABLE) {
        expect(sql).not.toContain(writeCapable);
      }
    }
  );
});

describe('operator SQL search_path pins', () => {
  const ALLOWED_PINS = new Set(['pg_catalog', 'pg_catalog, pg_temp']);

  it.each(OPERATOR_SCRIPTS)('%s pins search_path right after every BEGIN', name => {
    const lines = linesOf(name);
    const unpinned: number[] = [];
    lines.forEach((line, index) => {
      if (line.trim() !== 'BEGIN;') return;
      // The first statement after BEGIN (skipping blanks and comments) must be the pin, so
      // nothing in the transaction can resolve a name through an app-writable schema first.
      const next = lines
        .slice(index + 1)
        .find(candidate => candidate.trim() !== '' && !candidate.trim().startsWith('--'));
      const pin = next
        ?.trim()
        .replace(/^SET LOCAL search_path = /, '')
        .replace(/;$/, '');
      if (pin === undefined || !ALLOWED_PINS.has(pin)) unpinned.push(index + 1);
    });
    expect(unpinned).toEqual([]);
  });

  it.each(ALL_SQL)(
    '%s pins every function and local search_path to pg_catalog or pg_catalog, pg_temp',
    name => {
      const sql = readFileSync(join(serviceRoot, 'sql', name), 'utf8');
      const offenders = searchPathPins(maskedSql(sql)).filter(pin => !ALLOWED_PINS.has(pin));
      expect(offenders).toEqual([]);
    }
  );

  it('restrict-usage-view.sql pins search_path via transaction-local set_config', () => {
    const sql = linesOf('restrict-usage-view.sql').join('\n');
    expect(sql).toContain("PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);");
    expect(sql).not.toMatch(/\bSET\s+LOCAL\b/);
  });

  it('finds a non-catalog pin inside a dollar-quoted block while masking its comments and strings', () => {
    const sql = [
      'DO $$',
      'BEGIN',
      '  -- SET LOCAL search_path = public;',
      "  PERFORM 'SET search_path = public';",
      '  SET LOCAL search_path = public;',
      'END',
      '$$;',
    ].join('\n');
    const offenders = searchPathPins(maskedSql(sql)).filter(pin => !ALLOWED_PINS.has(pin));
    expect(offenders).toEqual(['public']);
  });

  it('requires the search_path pin in a function header rather than its body', () => {
    const statement = [
      'CREATE FUNCTION example() RETURNS void LANGUAGE plpgsql AS $$',
      'BEGIN',
      '  SET LOCAL search_path = pg_catalog, pg_temp;',
      'END',
      '$$;',
    ].join('\n');
    expect(searchPathPins(statementOutsideBodies(statement))).toEqual([]);
  });

  it('setup-lease-issuer-app.sql pins pg_catalog, pg_temp on the transaction and every helper', () => {
    const lines = linesOf('setup-lease-issuer-app.sql');
    const beginIndex = lines.findIndex(line => line.trim() === 'BEGIN;');
    expect(beginIndex).toBeGreaterThanOrEqual(0);
    const beginPin = lines
      .slice(beginIndex + 1)
      .find(candidate => candidate.trim() !== '' && !candidate.trim().startsWith('--'));
    expect(beginPin?.trim()).toBe('SET LOCAL search_path = pg_catalog, pg_temp;');

    const sql = lines.join('\n');
    const definitions = [...sql.matchAll(/^[ \t]*CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\b/gim)];
    expect(definitions.length).toBeGreaterThanOrEqual(8);
    const unpinned: string[] = [];
    for (const match of definitions) {
      const start = match.index ?? 0;
      const clauses = statementOutsideBodies(sql.slice(start));
      const pins = searchPathPins(clauses);
      if (pins.length === 0 || pins.some(pin => pin !== 'pg_catalog, pg_temp')) {
        const lineEnd = sql.indexOf('\n', start);
        unpinned.push(sql.slice(start, lineEnd === -1 ? undefined : lineEnd));
      }
    }
    expect(unpinned).toEqual([]);
  });

  it('setup-lease-issuer-app.sql casts regrole operands in pg_auth_members lookups', () => {
    const sql = linesOf('setup-lease-issuer-app.sql').join('\n');
    const marker = 'FROM pg_catalog.pg_auth_members';
    const blocks: string[] = [];
    let cursor = 0;
    while (true) {
      const start = sql.indexOf(marker, cursor);
      if (start === -1) break;
      let depth = 0;
      let end = sql.length;
      for (let index = start + marker.length; index < sql.length; index++) {
        const char = sql[index];
        if (char === "'") {
          index++;
          while (index < sql.length) {
            if (sql[index] === "'" && sql[index + 1] === "'") index += 2;
            else if (sql[index] === "'") break;
            else index++;
          }
        } else if (char === '(') {
          depth++;
        } else if (char === ')') {
          if (depth === 0) {
            end = index;
            break;
          }
          depth--;
        } else if (char === ';' && depth === 0) {
          end = index;
          break;
        }
      }
      blocks.push(sql.slice(start + marker.length, end));
      cursor = end + 1;
    }
    expect(blocks.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const block of blocks) {
      for (const comparison of block.matchAll(
        /\b(?:roleid|member|grantor)\s*=\s*([^\n;]*?)(?=\s+(?:AND|OR)\b|\s*$)/gim
      )) {
        const operand = comparison[1]?.trim() ?? '';
        if (/::pg_catalog\.oid$/.test(operand) || /^(?:tracked\.role|mig_oid)$/.test(operand)) {
          continue;
        }
        offenders.push(operand);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('setup-lease-issuer-app.sql restores TEMP for tracked operator logins on rerun', () => {
    const sql = linesOf('setup-lease-issuer-app.sql').join('\n');
    const revokeAt = sql.indexOf('REVOKE TEMP ON DATABASE %I FROM PUBLIC');
    expect(revokeAt).toBeGreaterThanOrEqual(0);
    const blockStart = sql.lastIndexOf('DO $$', revokeAt);
    const blockEnd = sql.indexOf('$$;', revokeAt);
    expect(blockStart).toBeGreaterThanOrEqual(0);
    expect(blockEnd).toBeGreaterThan(revokeAt);
    const hygiene = sql.slice(blockStart, blockEnd);
    const operatorLoop = [
      ...hygiene.matchAll(/FOR\s+(\w+)\s+IN\s+([\s\S]*?)LOOP([\s\S]*?)END LOOP/g),
    ].find(match => match[2]?.includes('kilo_mig_lease.lease_role'));
    expect(operatorLoop).toBeDefined();
    const variable = operatorLoop?.[1] ?? '';
    const query = operatorLoop?.[2] ?? '';
    const body = operatorLoop?.[3] ?? '';
    expect(query).toMatch(/JOIN\s+pg_catalog\.pg_roles\s+\w+\s+ON\s+\w+\.oid\s*=\s*\w+\.role/);
    expect(query).toMatch(/\btarget\s+IN\s*\(\s*'app-readonly'\s*,\s*'app-dml'\s*\)/);
    expect(body).toMatch(/EXECUTE\s+pg_catalog\.format\('GRANT TEMP ON DATABASE %I TO %I',/);
    expect(body).toContain(`${variable}.rolname`);
  });

  it('setup-lease-issuer-app.sql checks extended statistics ownership before reassigning', () => {
    const sql = linesOf('setup-lease-issuer-app.sql').join('\n');
    const guardEnd = sql.indexOf('refusing REASSIGN OWNED');
    expect(guardEnd).toBeGreaterThanOrEqual(0);
    const guardStart = sql.lastIndexOf('IF EXISTS (', guardEnd);
    expect(guardStart).toBeGreaterThanOrEqual(0);
    const guard = sql.slice(guardStart, guardEnd);
    expect(guard).toContain('starts_with(owned.nspname');
    expect(guard).toMatch(/owned\.objowner\s*=\s*\w+\.role/);
    for (const catalog of [
      'pg_class',
      'pg_proc',
      'pg_type',
      'pg_statistic_ext',
      'pg_operator',
      'pg_opclass',
      'pg_opfamily',
      'pg_conversion',
      'pg_collation',
      'pg_ts_config',
      'pg_ts_dict',
    ]) {
      expect(guard).toContain(`pg_catalog.${catalog}`);
    }
    expect(guard).toMatch(
      /SELECT\s+st\.stxowner,\s*\w+\.nspname\s+FROM\s+pg_catalog\.pg_statistic_ext\s+st\s+JOIN\s+pg_catalog\.pg_namespace\s+\w+\s+ON\s+\w+\.oid\s*=\s*st\.stxnamespace/
    );
  });

  it('setup-lease-issuer-app.sql classifies tables from one relation snapshot before granting', () => {
    const sql = readFileSync(join(serviceRoot, 'sql', 'setup-lease-issuer-app.sql'), 'utf8');
    const start = sql.indexOf('CREATE OR REPLACE FUNCTION kilo_mig_lease.create_operator_lease(');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = sql.indexOf('$$;', start);
    expect(end).toBeGreaterThan(start);
    const body = sql.slice(start, end);

    const arrayMatch = /excluded_tables\s+constant\s+text\[\]\s*:=\s*ARRAY\[([\s\S]*?)\]/i.exec(
      body
    );
    expect(arrayMatch).not.toBeNull();
    const excluded = [...(arrayMatch?.[1] ?? '').matchAll(/'([^']+)'/g)].map(match => match[1]);
    expect(new Set(excluded).size).toBe(excluded.length);

    const prefixMatch = /protected_prefixes\s+constant\s+text\[\]\s*:=\s*ARRAY\[([\s\S]*?)\]/i.exec(
      body
    );
    expect(prefixMatch).not.toBeNull();
    const prefixes = [...(prefixMatch?.[1] ?? '').matchAll(/'([^']+)'/g)].map(match => match[1]);
    expect(prefixes).toEqual(
      expect.arrayContaining(['web_browser_', 'web_session_', 'play_integrity_'])
    );

    const protectedSql = readFileSync(
      join(serviceRoot, 'sql', 'browser-acl/browser-protected-relations.sql'),
      'utf8'
    );
    const protectedRelations = [...protectedSql.matchAll(/\('public',\s*'([^']+)'\)/g)].map(
      match => match[1]
    );
    const protectedTables = protectedRelations.filter(name => name !== 'microdollar_usage_view');
    expect(protectedTables.length).toBeGreaterThanOrEqual(5);
    expect(excluded).toEqual(
      expect.arrayContaining([...protectedTables, 'uts_guided_subject_reservations'])
    );

    const snapshotAt = body.indexOf('INTO grant_tables, unclassified');
    const createRoleAt = body.indexOf('CREATE ROLE %I NOLOGIN');
    const snapshotStart = body.lastIndexOf('\n  SELECT\n', snapshotAt);
    const snapshotEnd = body.indexOf('CREATE ROLE %I NOLOGIN', snapshotAt);
    expect(snapshotAt).toBeGreaterThanOrEqual(0);
    expect(createRoleAt).toBeGreaterThan(snapshotAt);
    expect(snapshotStart).toBeGreaterThanOrEqual(0);
    expect(snapshotEnd).toBeGreaterThan(snapshotAt);
    const snapshot = body.slice(snapshotStart, snapshotEnd);
    expect(snapshot).toContain('pg_catalog.array_agg(t.oid ORDER BY t.oid)');
    expect(snapshot).toContain('ARRAY[]::oid[]');
    expect(snapshot).toContain('FROM pg_catalog.pg_class c');
    expect(snapshot).toContain("c.relkind IN ('r', 'p')");
    expect(snapshot).toContain('t.relname::text <> ALL (excluded_tables)');
    expect(snapshot).toContain('pg_catalog.unnest(protected_prefixes)');
    expect(snapshot).toContain('pg_catalog.starts_with(c.relname::text, p.prefix)');
    expect(snapshot).toMatch(/IF\s+unclassified\s+IS\s+NOT\s+NULL\s+THEN/);

    const loopAt = body.indexOf('FOREACH table_oid IN ARRAY grant_tables LOOP');
    expect(loopAt).toBeGreaterThanOrEqual(0);
    const loopEnd = body.indexOf('END LOOP', loopAt);
    expect(loopEnd).toBeGreaterThan(loopAt);
    const grantLoop = body.slice(loopAt, loopEnd);
    expect(grantLoop).toContain('WHERE c.oid = table_oid');
    expect(grantLoop).toContain('LOCK TABLE %I.%I IN ACCESS SHARE MODE');
    expect(grantLoop).toContain('pg_catalog.starts_with(table_name, p.prefix)');
    expect(grantLoop).toMatch(/RAISE\s+EXCEPTION\s+'unclassified protected table/);
    expect(grantLoop).toContain('GRANT SELECT ON TABLE %I.%I TO %I');
    expect(grantLoop).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO %I');
  });

  it.each([
    'harden-runtime-db-roles.sql',
    'setup-internal-read-proxy.sql',
    'setup-lease-issuer-app.sql',
    'setup-lease-issuer-uts.sql',
    'browser-acl/browser-acl-matrix.sql',
    SHARED_SECURITY_PREAMBLE,
  ] as const)('%s calls format only as pg_catalog.format', name => {
    const offenders = linesOf(name).filter(
      line => !line.trim().startsWith('--') && /(?<!pg_catalog\.)\bformat\(/.test(line)
    );
    expect(offenders).toEqual([]);
  });
});

const SECRET_ENV_VARS = [
  'KILO_LEASE_ISSUER_PASSWORD',
  'KILO_INTERNAL_READ_PROXY_PASSWORD',
] as const;

function secretLoaderProgram(): string {
  const sql = readFileSync(join(serviceRoot, 'sql', SHARED_SECURITY_PREAMBLE), 'utf8');
  const match =
    /^\\copy kilo_setup_secret \(password\) FROM PROGRAM '((?:[^']|'')*)' WITH \(FORMAT binary\)$/m.exec(
      sql
    );
  expect(match).not.toBeNull();
  return (match?.[1] ?? '').replace(/''/g, "'");
}

function runSecretLoader(env: Record<string, string>) {
  const program = secretLoaderProgram();
  return spawnSync('sh', ['-c', program], {
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'buffer',
  });
}

function pgcopyFrame(password: string): Buffer {
  const payload = Buffer.from(password, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length, 0);
  return Buffer.concat([
    Buffer.from([0x50, 0x47, 0x43, 0x4f, 0x50, 0x59, 0x0a, 0xff, 0x0d, 0x0a, 0x00]),
    Buffer.alloc(8),
    Buffer.from([0x00, 0x01]),
    length,
    payload,
    Buffer.from([0xff, 0xff]),
  ]);
}

describe('operator SQL shared security preamble secret loader', () => {
  const VALID_PASSWORD = 'a'.repeat(32);

  it.each([
    ['missing selector', { KILO_LEASE_ISSUER_PASSWORD: VALID_PASSWORD }],
    ['empty selector', { KILO_SETUP_SECRET_ENV: '', KILO_LEASE_ISSUER_PASSWORD: VALID_PASSWORD }],
    [
      'unlisted selector',
      {
        KILO_SETUP_SECRET_ENV: 'KILO_OTHER_PASSWORD',
        KILO_OTHER_PASSWORD: VALID_PASSWORD,
      },
    ],
    [
      'selector/variable mismatch',
      {
        KILO_SETUP_SECRET_ENV: 'KILO_LEASE_ISSUER_PASSWORD',
        KILO_INTERNAL_READ_PROXY_PASSWORD: VALID_PASSWORD,
      },
    ],
  ] as const)('exits 22 with empty stdout for %s', (_label, env) => {
    const result = runSecretLoader(env);
    expect(result.status).toBe(22);
    expect(result.stdout).toHaveLength(0);
  });

  const DISALLOWED_PASSWORDS = [
    ['unset', undefined],
    ['empty', ''],
    ['31 characters', 'a'.repeat(31)],
    ['space', `${'a'.repeat(32)} `],
    ['newline', `${'a'.repeat(32)}\n`],
    ['dollar sign', `${'a'.repeat(32)}$`],
    ['semicolon', `${'a'.repeat(32)};`],
    ['colon', `${'a'.repeat(32)}:`],
    ['exclamation mark', `${'a'.repeat(32)}!`],
    ['at sign', `${'a'.repeat(32)}@`],
    ['percent sign', `${'a'.repeat(32)}%`],
    ['single quote', `${'a'.repeat(32)}'`],
    ['double quote', `${'a'.repeat(32)}"`],
    ['backslash', `${'a'.repeat(32)}\\`],
    ['non-ASCII character', `${'a'.repeat(32)}é`],
  ] as const;

  it.each(SECRET_ENV_VARS)('rejects invalid %s values with exit 22 and empty stdout', envVar => {
    for (const [label, password] of DISALLOWED_PASSWORDS) {
      const env: Record<string, string> = { KILO_SETUP_SECRET_ENV: envVar };
      if (password !== undefined) env[envVar] = password;
      const result = runSecretLoader(env);
      expect(result.status, label).toBe(22);
      expect(result.stdout, label).toHaveLength(0);
    }
  });

  it.each(SECRET_ENV_VARS)('emits a PGCOPY frame for valid %s values', envVar => {
    const fullAllowedSet = `-${'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~+/=-'.repeat(
      2
    )}`;
    for (const password of [VALID_PASSWORD, fullAllowedSet, 'x'.repeat(260)]) {
      const result = runSecretLoader({ KILO_SETUP_SECRET_ENV: envVar, [envVar]: password });
      expect(result.status).toBe(0);
      expect(result.stdout).toEqual(pgcopyFrame(password));
    }
  });
});

describe('operator SQL shared security preamble', () => {
  it('fails closed on setup_secret_env and disables and verifies all logging settings', () => {
    const sql = readFileSync(join(serviceRoot, 'sql', SHARED_SECURITY_PREAMBLE), 'utf8');
    const lines = sql.split('\n');
    expect(lines.some(line => line.trim() === 'BEGIN;')).toBe(false);
    expect(searchPathPins(maskedSql(sql))).toEqual([]);
    expect(sql).toContain('\\if :{?setup_secret_env}');
    expect(sql).toContain("RAISE EXCEPTION 'setup_secret_env is required'");

    const disableStart = sql.indexOf('-- Disable logging only when unsafe');
    const verifyStart = sql.indexOf('-- Fail closed: verify the session state');
    const setenvAt = sql.indexOf('\\setenv KILO_SETUP_SECRET_ENV :setup_secret_env');
    const createAt = sql.indexOf(
      'CREATE TEMP TABLE kilo_setup_secret (password text NOT NULL) ON COMMIT DROP;'
    );
    const copyAt = sql.indexOf('\\copy kilo_setup_secret (password) FROM PROGRAM');
    expect(disableStart).toBeGreaterThanOrEqual(0);
    expect(verifyStart).toBeGreaterThan(disableStart);
    expect(setenvAt).toBeGreaterThan(verifyStart);
    expect(createAt).toBeGreaterThan(setenvAt);
    expect(copyAt).toBeGreaterThan(createAt);

    const disable = sql.slice(disableStart, verifyStart);
    const verify = sql.slice(verifyStart, setenvAt);
    for (const setting of LOGGING_SETTINGS) {
      expect(disable).toContain(setting);
      expect(verify).toContain(setting);
    }
    expect((disable.match(/EXCEPTION WHEN insufficient_privilege/g) ?? []).length).toBe(10);
    expect((verify.match(/RAISE EXCEPTION/g) ?? []).length).toBe(10);

    const copyLines = lines.filter(line => line.trimStart().startsWith('\\copy'));
    expect(copyLines).toHaveLength(1);
    const copyLine = copyLines[0] ?? '';
    expect(copyLine).not.toMatch(/:[A-Za-z_]/);
    expect(copyLine).toContain('KILO_LEASE_ISSUER_PASSWORD');
    expect(copyLine).toContain('KILO_INTERNAL_READ_PROXY_PASSWORD');
    expect(copyLine).toContain('case "$S" in');
    expect(copyLine).toContain('case "$P" in');
    expect(copyLine).not.toContain('eval');
  });

  it.each(SECURITY_PREAMBLE_CALLERS)(
    '%s includes the shared security preamble after pinning search_path',
    (name, envVar) => {
      const lines = linesOf(name);
      const beginIndex = lines.findIndex(line => line.trim() === 'BEGIN;');
      expect(beginIndex).toBeGreaterThanOrEqual(0);
      const pinIndex = lines.findIndex(
        (line, index) => index > beginIndex && line.trim() !== '' && !line.trim().startsWith('--')
      );
      expect(lines[pinIndex]?.trim().startsWith('SET LOCAL search_path = ')).toBe(true);
      const timeoutLine = lines.findIndex(
        (line, index) => index > pinIndex && line.trim() === "SET LOCAL lock_timeout = '5s';"
      );
      const statementTimeoutLine = lines.findIndex(
        (line, index) =>
          index > timeoutLine && line.trim() === "SET LOCAL statement_timeout = '30s';"
      );
      expect(timeoutLine).toBeGreaterThan(pinIndex);
      expect(statementTimeoutLine).toBeGreaterThan(timeoutLine);

      const includeIndex = lines.findIndex(
        line => line.trim() === '\\ir setup-security-preamble.sql'
      );
      expect(includeIndex).toBeGreaterThan(statementTimeoutLine);
      expect(lines[includeIndex - 1]?.trim()).toBe(`\\set setup_secret_env ${envVar}`);

      const beforeBegin = lines.slice(0, beginIndex).join('\n');
      expect(beforeBegin).toMatch(
        new RegExp(`\\\\getenv \\w+ ${envVar}\\n\\\\(?:else\\n\\\\getenv|endif)`)
      );
      expect(beforeBegin).toContain(`Set ${envVar} in the environment`);
      expect(beforeBegin).toContain(`RAISE EXCEPTION '${envVar} is not set'`);

      const sql = lines.join('\n');
      const activeLines = lines
        .map(line => line.trim())
        .filter(line => line !== '' && !line.startsWith('--'));
      expect(activeLines.some(line => /CREATE TEMP TABLE \w*secret/.test(line))).toBe(false);
      expect(activeLines.some(line => line.startsWith('\\copy'))).toBe(false);
      expect(activeLines.some(line => line.includes('cannot be disabled'))).toBe(false);
      expect(activeLines.some(line => line.includes('logging is enabled'))).toBe(false);
      const reads = [...sql.matchAll(/SELECT password INTO STRICT pw FROM (\w+);/g)].map(
        match => match[1]
      );
      expect(reads.length).toBeGreaterThan(0);
      expect(new Set(reads)).toEqual(new Set(['kilo_setup_secret']));
    }
  );
});
