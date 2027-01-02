import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import {
  canonicalOrLegacyGitHubInstallationSql,
  healthyCanonicalGitHubInstallationSql,
} from './organization-github-connection';

const dialect = new PgDialect();

type AssociationRow = {
  id: string;
  platform_installation_id: string | null;
  github_app_type: string | null;
  github_installation_id: string | null;
};

type InstallationRow = {
  id: string;
  github_app_type: string;
  installation_id: string;
  lifecycle_state: string;
  suspended_at: string | null;
  deleted_at: string | null;
  auth_invalid_at: string | null;
};

const defaultAssociation: AssociationRow = {
  id: 'integration-1',
  platform_installation_id: '100',
  github_app_type: null,
  github_installation_id: null,
};

const healthyInstallation: InstallationRow = {
  id: 'canonical-1',
  github_app_type: 'standard',
  installation_id: '100',
  lifecycle_state: 'active',
  suspended_at: null,
  deleted_at: null,
  auth_invalid_at: null,
};

let db: DatabaseSync;

function insertAssociation(overrides: Partial<AssociationRow> = {}) {
  const row = { ...defaultAssociation, ...overrides };
  db.prepare(
    `INSERT INTO platform_integrations
      (id, platform_installation_id, github_app_type, github_installation_id)
     VALUES (?, ?, ?, ?)`
  ).run(row.id, row.platform_installation_id, row.github_app_type, row.github_installation_id);
}

function insertInstallation(overrides: Partial<InstallationRow> = {}) {
  const row = { ...healthyInstallation, ...overrides };
  db.prepare(
    `INSERT INTO github_app_installations
      (id, github_app_type, installation_id, lifecycle_state, suspended_at, deleted_at, auth_invalid_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.github_app_type,
    row.installation_id,
    row.lifecycle_state,
    row.suspended_at,
    row.deleted_at,
    row.auth_invalid_at
  );
}

function matches(predicate: SQL | undefined): boolean {
  if (!predicate) {
    throw new Error('expected a SQL predicate');
  }
  const query = dialect.sqlToQuery(predicate);
  const params: SQLInputValue[] = [];
  const sql = query.sql.replace(/\$(\d+)/g, (_placeholder, index: string) => {
    params.push(query.params[Number(index) - 1] as SQLInputValue);
    return '?';
  });
  const rows = db
    .prepare(
      `SELECT 1
       FROM platform_integrations
       LEFT JOIN github_app_installations
         ON github_app_installations.id = platform_integrations.github_installation_id
       WHERE ${sql}`
    )
    .all(...params);
  return rows.length > 0;
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE platform_integrations (
      id TEXT PRIMARY KEY,
      platform_installation_id TEXT,
      github_app_type TEXT,
      github_installation_id TEXT
    );
    CREATE TABLE github_app_installations (
      id TEXT PRIMARY KEY,
      github_app_type TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      lifecycle_state TEXT NOT NULL,
      suspended_at TEXT,
      deleted_at TEXT,
      auth_invalid_at TEXT
    );
  `);
});

afterEach(() => {
  db.close();
});

describe('healthyCanonicalGitHubInstallationSql', () => {
  it('admits a healthy matching canonical installation by default', () => {
    insertAssociation({ github_installation_id: 'canonical-1' });
    insertInstallation();

    expect(matches(healthyCanonicalGitHubInstallationSql())).toBe(true);
    expect(
      matches(healthyCanonicalGitHubInstallationSql({ allowAuthenticationRecovery: false }))
    ).toBe(true);
  });

  it('defaults a missing association app type to standard', () => {
    insertAssociation({
      platform_installation_id: '100',
      github_app_type: null,
      github_installation_id: 'canonical-1',
    });
    insertInstallation({ github_app_type: 'standard', installation_id: '100' });

    expect(matches(healthyCanonicalGitHubInstallationSql())).toBe(true);
  });

  it.each([
    ['omitted', undefined],
    ['false', { allowAuthenticationRecovery: false }],
  ])(
    'rejects an authentication-invalid canonical installation when recovery is %s',
    (_label, options) => {
      insertAssociation({ github_installation_id: 'canonical-1' });
      insertInstallation({ auth_invalid_at: '2026-01-01T00:00:00.000Z' });

      expect(matches(healthyCanonicalGitHubInstallationSql(options))).toBe(false);
    }
  );

  it('admits an otherwise healthy auth-invalid canonical installation during recovery', () => {
    insertAssociation({ github_installation_id: 'canonical-1' });
    insertInstallation({ auth_invalid_at: '2026-01-01T00:00:00.000Z' });

    expect(
      matches(healthyCanonicalGitHubInstallationSql({ allowAuthenticationRecovery: true }))
    ).toBe(true);
  });

  it.each([
    ['a suspended installation', { suspended_at: '2026-01-01T00:00:00.000Z' }, {}],
    ['a deleted installation', { deleted_at: '2026-01-01T00:00:00.000Z' }, {}],
    ['an inactive installation', { lifecycle_state: 'unknown' }, {}],
    ['an installation with a different identity', { installation_id: '200' }, {}],
    [
      'a lite canonical installation for a standard association',
      { github_app_type: 'lite' },
      { github_app_type: 'standard' },
    ],
    [
      'a standard canonical installation for a lite association',
      { github_app_type: 'standard' },
      { github_app_type: 'lite' },
    ],
  ])(
    'does not admit %s during authentication recovery',
    (
      _label,
      installationOverrides: Partial<InstallationRow>,
      associationOverrides: Partial<AssociationRow>
    ) => {
      insertAssociation({ github_installation_id: 'canonical-1', ...associationOverrides });
      insertInstallation({
        auth_invalid_at: '2026-01-01T00:00:00.000Z',
        ...installationOverrides,
      });

      expect(
        matches(healthyCanonicalGitHubInstallationSql({ allowAuthenticationRecovery: true }))
      ).toBe(false);
    }
  );
});

describe('canonicalOrLegacyGitHubInstallationSql', () => {
  it('rejects authentication-invalid canonical installations unless recovery is explicit', () => {
    insertAssociation({ github_installation_id: 'canonical-1' });
    insertInstallation({ auth_invalid_at: '2026-01-01T00:00:00.000Z' });

    expect(matches(canonicalOrLegacyGitHubInstallationSql())).toBe(false);
    expect(
      matches(canonicalOrLegacyGitHubInstallationSql({ allowAuthenticationRecovery: false }))
    ).toBe(false);
    expect(
      matches(canonicalOrLegacyGitHubInstallationSql({ allowAuthenticationRecovery: true }))
    ).toBe(true);
  });

  it('admits an unbound legacy association when no canonical row exists for its identity', () => {
    insertAssociation();

    expect(matches(canonicalOrLegacyGitHubInstallationSql())).toBe(true);
    expect(
      matches(canonicalOrLegacyGitHubInstallationSql({ allowAuthenticationRecovery: true }))
    ).toBe(true);
  });

  it.each([
    ['omitted', undefined],
    ['false', { allowAuthenticationRecovery: false }],
    ['true', { allowAuthenticationRecovery: true }],
  ])(
    'rejects an unbound legacy association when a canonical row exists (recovery %s)',
    (_label, options) => {
      insertAssociation();
      insertInstallation({ auth_invalid_at: '2026-01-01T00:00:00.000Z' });

      expect(matches(canonicalOrLegacyGitHubInstallationSql(options))).toBe(false);
    }
  );

  it('rejects an unbound legacy lite association when a lite canonical row exists', () => {
    insertAssociation({ github_app_type: 'lite' });
    insertInstallation({ github_app_type: 'lite' });

    expect(matches(canonicalOrLegacyGitHubInstallationSql())).toBe(false);
  });

  it('admits an unbound legacy association when only another app type canonical row exists', () => {
    insertAssociation({ github_app_type: 'standard' });
    insertInstallation({ github_app_type: 'lite' });

    expect(matches(canonicalOrLegacyGitHubInstallationSql())).toBe(true);
  });

  it('admits an unbound legacy association when only another identity canonical row exists', () => {
    insertAssociation({ github_app_type: 'standard' });
    insertInstallation({ installation_id: '200' });

    expect(matches(canonicalOrLegacyGitHubInstallationSql())).toBe(true);
    expect(
      matches(canonicalOrLegacyGitHubInstallationSql({ allowAuthenticationRecovery: true }))
    ).toBe(true);
  });

  it('does not let recovery bypass canonical health checks', () => {
    insertAssociation({ github_installation_id: 'canonical-1' });
    insertInstallation({
      auth_invalid_at: '2026-01-01T00:00:00.000Z',
      suspended_at: '2026-01-01T00:00:00.000Z',
    });

    expect(
      matches(canonicalOrLegacyGitHubInstallationSql({ allowAuthenticationRecovery: true }))
    ).toBe(false);
  });

  it('does not let recovery bypass canonical identity checks', () => {
    insertAssociation({ github_installation_id: 'canonical-1' });
    insertInstallation({
      installation_id: '200',
      auth_invalid_at: '2026-01-01T00:00:00.000Z',
    });

    expect(
      matches(canonicalOrLegacyGitHubInstallationSql({ allowAuthenticationRecovery: true }))
    ).toBe(false);
  });
});
