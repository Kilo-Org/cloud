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
  'setup-internal-read-proxy.sql',
  'setup-lease-issuer-app.sql',
  'setup-lease-issuer-uts.sql',
  'browser-acl/browser-acl-matrix.sql',
] as const;

const ALL_SQL = [
  ...OPERATOR_SCRIPTS,
  'browser-acl/browser-acl-upgrade.sql',
  'browser-acl/browser-materialized-view-allowlist.sql',
  'browser-acl/browser-protected-relations.sql',
] as const;

function linesOf(name: string): string[] {
  return readFileSync(join(serviceRoot, 'sql', name), 'utf8').split('\n');
}

function functionSql(name: string, fn: string): string {
  const sql = readFileSync(join(serviceRoot, 'sql', name), 'utf8');
  const start = sql.indexOf(`FUNCTION kilo_mig_lease.${fn}(`);
  if (start === -1) throw new Error(`${name} does not define kilo_mig_lease.${fn}`);
  const rest = sql.slice(start);
  const next = rest.slice(1).search(/\nCREATE OR REPLACE FUNCTION |\nREVOKE ALL ON FUNCTION /);
  return next === -1 ? rest : rest.slice(0, next + 1);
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
  it.each(OPERATOR_SCRIPTS)('%s pins search_path right after every BEGIN', name => {
    const lines = linesOf(name);
    const unpinned: number[] = [];
    const expectedPin =
      name === 'setup-lease-issuer-app.sql' || name === 'setup-lease-issuer-uts.sql'
        ? 'SET LOCAL search_path = pg_catalog, pg_temp;'
        : 'SET LOCAL search_path = pg_catalog;';
    lines.forEach((line, index) => {
      if (line.trim() !== 'BEGIN;') return;
      // The first statement after BEGIN (skipping blanks and comments) must be the pin, so
      // nothing in the transaction can resolve a name through an app-writable schema first.
      const next = lines
        .slice(index + 1)
        .find(candidate => candidate.trim() !== '' && !candidate.trim().startsWith('--'));
      if (next?.trim() !== expectedPin) unpinned.push(index + 1);
    });
    expect(unpinned).toEqual([]);
  });

  it.each(ALL_SQL)(
    '%s pins every function search_path to pg_catalog, pg_temp and every local pin to pg_catalog',
    name => {
      const lines = linesOf(name);
      const functionOffenders = lines.filter(line => {
        if (line.trim().startsWith('--')) return false;
        const pinned = /SET search_path = ([^;]+?) AS /.exec(line);
        return pinned !== null && pinned[1].trim() !== 'pg_catalog, pg_temp';
      });
      expect(functionOffenders).toEqual([]);

      const functionCount = lines.filter(line =>
        /^\s*CREATE (?:OR REPLACE )?FUNCTION\b/.test(line)
      ).length;
      const functionPinCount = lines.filter(line =>
        /SET search_path = [^;]+? AS /.test(line)
      ).length;
      expect(functionPinCount).toBe(functionCount);

      const localOffenders = lines.filter(line => {
        if (line.trim().startsWith('--')) return false;
        const pinned = /SET LOCAL search_path = ([^;]+);/.exec(line);
        return pinned !== null && !['pg_catalog', 'pg_catalog, pg_temp'].includes(pinned[1].trim());
      });
      expect(localOffenders).toEqual([]);
    }
  );

  it('finalize_lease_role rejects unfinalized roles that own objects before granting migration_role', () => {
    const body = functionSql('setup-lease-issuer-app.sql', 'finalize_lease_role');
    expect(body).toMatch(/pg_catalog\.pg_shdepend/);
    expect(body).toMatch(/deptype = 'o'/);
    const guardAt = body.indexOf("deptype = 'o'");
    const grantAt = body.indexOf('GRANT %I TO %I');
    expect(guardAt).toBeGreaterThan(-1);
    expect(grantAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(grantAt);
  });

  it.each(['setup-lease-issuer-app.sql', 'setup-lease-issuer-uts.sql'] as const)(
    '%s drop_lease rejects temporary schemas and objects before REASSIGN OWNED',
    name => {
      const body = functionSql(name, 'drop_lease');
      expect(body).toMatch(/pg_catalog\.pg_shdepend/);
      expect(body).toMatch(/pg_catalog\.pg_depend/);
      expect(body).toMatch(/pg_catalog\.pg_namespace/);
      expect(body).toMatch(/nspname LIKE 'pg_temp%'/);
      expect(body).toMatch(/nspname LIKE 'pg_toast_temp%'/);
      expect(body).toMatch(/deptype = 'o'/);
      const guardAt = body.indexOf("deptype = 'o'");
      const reassignAt = body.indexOf('REASSIGN OWNED BY %I TO');
      expect(guardAt).toBeGreaterThan(-1);
      expect(reassignAt).toBeGreaterThan(-1);
      expect(guardAt).toBeLessThan(reassignAt);
    }
  );

  it.each([
    'harden-runtime-db-roles.sql',
    'setup-internal-read-proxy.sql',
    'setup-lease-issuer-app.sql',
    'setup-lease-issuer-uts.sql',
    'browser-acl/browser-acl-matrix.sql',
  ] as const)('%s calls format only as pg_catalog.format', name => {
    const offenders = linesOf(name).filter(
      line => !line.trim().startsWith('--') && /(?<!pg_catalog\.)\bformat\(/.test(line)
    );
    expect(offenders).toEqual([]);
  });
});
