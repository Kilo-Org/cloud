import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { UTS_FIRST_PARTY_CLIENTS } from '@kilocode/uts-contracts';
import { renderAttestationClientsTriggerSql } from '../../scripts/attestation-clients-migration';
import { loadMigrations } from '../../scripts/migrator';
import { FIRST_PARTY_CLIENTS } from '../../src/oauth/clients';

/**
 * The exchange statement's backstop (`uts.require_code_attestation`, created by migration 0017)
 * names the clients that need device attestation in SQL. That list lives canonically in the
 * contracts catalog: the latest active migration defining the trigger function must match the
 * renderer's output byte-for-byte, and both must equal the Worker's and the contracts'
 * attestation-required clients, so any change to the required client list requires generating a
 * new migration from `scripts/attestation-clients-migration.ts` rather than editing SQL by hand.
 */

const SERVICE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const IMMUTABLE_MIGRATION_0017 = resolve(SERVICE_DIR, 'migrations/0017_mobile_attestation.sql');

const TRIGGER_FUNCTION =
  /CREATE(?: OR REPLACE)? FUNCTION uts\.require_code_attestation\(\)[\s\S]*?\n\$\$;/;

/** The trigger function definition with a stable `CREATE OR REPLACE` prefix. */
function triggerFunction(sql: string): string {
  const match = TRIGGER_FUNCTION.exec(sql);
  if (match === null) throw new Error('expected the attestation trigger function');
  return match[0].replace(/^CREATE(?: OR REPLACE)? FUNCTION/, 'CREATE OR REPLACE FUNCTION');
}

/** The quoted client ids in the trigger's `NEW.client_id IN (...)`. */
function triggerClientIds(sql: string): string[] {
  const match = /NEW\.client_id IN \(([^)]*)\)/.exec(sql);
  if (match === null) return [];
  return [...match[1].matchAll(/'([^']*)'/g)].map(quoted => quoted[1]).sort();
}

describe('the attestation backstop client list', () => {
  const rendered = renderAttestationClientsTriggerSql();
  const renderedIds = triggerClientIds(triggerFunction(rendered));
  let trigger = '';
  let triggerIds: string[] = [];

  beforeAll(async () => {
    const migrations = await loadMigrations();
    const activeMigration = migrations.findLast(migration => TRIGGER_FUNCTION.test(migration.sql));
    if (activeMigration === undefined) {
      throw new Error('expected a migration defining uts.require_code_attestation()');
    }
    trigger = triggerFunction(activeMigration.sql);
    triggerIds = triggerClientIds(trigger);
  });

  it('names at least one client', () => {
    expect(triggerIds.length).toBeGreaterThan(0);
  });

  it('matches the rendered function from contracts byte-for-byte', () => {
    expect(trigger).toBe(rendered.trimEnd());
  });

  it('leaves immutable migration 0017 unchanged with its trigger binding', () => {
    const original = readFileSync(IMMUTABLE_MIGRATION_0017, 'utf8');
    expect(original).toContain('CREATE FUNCTION uts.require_code_attestation() RETURNS trigger');
    expect(original).not.toContain('CREATE OR REPLACE FUNCTION uts.require_code_attestation()');
    expect(original).toContain('EXECUTE FUNCTION uts.require_code_attestation();');
  });

  it("equals the Worker's attestation-required clients", () => {
    const worker = [...FIRST_PARTY_CLIENTS.values()]
      .filter(client => client.attestation === 'required')
      .map(client => client.clientId)
      .sort();
    expect(triggerIds).toEqual(worker);
    expect(renderedIds).toEqual(worker);
  });

  it("equals the contracts' attestation-required clients", () => {
    const contracts = UTS_FIRST_PARTY_CLIENTS.filter(
      client => client.kind === 'public_native' && client.attestation === 'required'
    )
      .map(client => client.clientId)
      .sort();
    expect(triggerIds).toEqual(contracts);
    expect(renderedIds).toEqual(contracts);
  });

  it('refuses to render when no client requires attestation', () => {
    expect(() =>
      renderAttestationClientsTriggerSql(
        UTS_FIRST_PARTY_CLIENTS.filter(
          client => !(client.kind === 'public_native' && client.attestation === 'required')
        )
      )
    ).toThrow();
  });

  it('sorts and quotes multiple attestation-required clients deterministically', () => {
    const sql = renderAttestationClientsTriggerSql([
      {
        kind: 'public_native',
        clientId: 'zeta-app',
        name: 'Zeta',
        clientClass: 'mobile',
        redirect: { kind: 'private_use_scheme', uri: 'zeta:/callback' },
        deviceGrant: false,
        attestation: 'required',
      },
      {
        kind: 'public_native',
        clientId: 'alpha-app',
        name: 'Alpha',
        clientClass: 'mobile',
        redirect: { kind: 'private_use_scheme', uri: 'alpha:/callback' },
        deviceGrant: false,
        attestation: 'required',
      },
    ]);
    expect(sql).toContain("IF NEW.client_id IN ('alpha-app', 'zeta-app')");
  });
});
