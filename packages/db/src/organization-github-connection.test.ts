import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DatabaseSync } from 'node:sqlite';

import {
  canonicalOrLegacyGitHubInstallationSql,
  healthyCanonicalGitHubInstallationSql,
} from './organization-github-connection';

const dialect = new PgDialect();

type CanonicalInstallationRow = {
  id: string;
  installation_id: string;
  github_app_type: 'standard' | 'lite';
  lifecycle_state: 'active' | 'suspended' | 'deleted' | 'unknown';
  suspended_at: string | null;
  auth_invalid_at: string | null;
  deleted_at: string | null;
};

type AssociationRow = {
  id: string;
  github_installation_id: string | null;
  platform_installation_id: string;
  github_app_type: 'standard' | 'lite' | null;
};

type Fixture = {
  association: AssociationRow;
  canonical?: CanonicalInstallationRow;
};

const healthyCanonical: CanonicalInstallationRow = {
  id: '00000000-0000-4000-8000-000000000010',
  installation_id: '100',
  github_app_type: 'standard',
  lifecycle_state: 'active',
  suspended_at: null,
  auth_invalid_at: null,
  deleted_at: null,
};

const linkedAssociation: AssociationRow = {
  id: '00000000-0000-4000-8000-000000000001',
  github_installation_id: healthyCanonical.id,
  platform_installation_id: '100',
  github_app_type: 'standard',
};

const unboundLegacyAssociation: AssociationRow = {
  id: '00000000-0000-4000-8000-000000000002',
  github_installation_id: null,
  platform_installation_id: '100',
  github_app_type: 'standard',
};

function evaluate(predicate: SQL | undefined, fixture: Fixture): boolean {
  if (!predicate) throw new Error('Expected a compiled canonical installation predicate');
  const database = new DatabaseSync(':memory:');
  try {
    database.exec(`
      CREATE TABLE platform_integrations (
        id TEXT PRIMARY KEY,
        github_installation_id TEXT,
        platform_installation_id TEXT,
        github_app_type TEXT
      );
      CREATE TABLE github_app_installations (
        id TEXT PRIMARY KEY,
        installation_id TEXT NOT NULL,
        github_app_type TEXT NOT NULL,
        lifecycle_state TEXT NOT NULL,
        suspended_at TEXT,
        auth_invalid_at TEXT,
        deleted_at TEXT
      );
    `);

    const insertAssociation = database.prepare(`
      INSERT INTO platform_integrations (
        id,
        github_installation_id,
        platform_installation_id,
        github_app_type
      ) VALUES (?, ?, ?, ?)
    `);
    insertAssociation.run(
      fixture.association.id,
      fixture.association.github_installation_id,
      fixture.association.platform_installation_id,
      fixture.association.github_app_type
    );

    if (fixture.canonical) {
      const insertCanonical = database.prepare(`
        INSERT INTO github_app_installations (
          id,
          installation_id,
          github_app_type,
          lifecycle_state,
          suspended_at,
          auth_invalid_at,
          deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const canonical = fixture.canonical;
      insertCanonical.run(
        canonical.id,
        canonical.installation_id,
        canonical.github_app_type,
        canonical.lifecycle_state,
        canonical.suspended_at,
        canonical.auth_invalid_at,
        canonical.deleted_at
      );
    }

    const compiled = dialect.sqlToQuery(predicate);
    const sqlText = compiled.sql.replace(/\$(\d+)/g, '?$1');
    const select = database.prepare(`
      SELECT (${sqlText}) AS eligible
      FROM platform_integrations
      LEFT JOIN github_app_installations
        ON platform_integrations.github_installation_id = github_app_installations.id
    `);
    const bindings: Record<string, string> = {};
    for (const match of sqlText.matchAll(/\?(\d+)/g)) {
      const position = Number(match[1]);
      bindings[`?${position}`] = compiled.params[position - 1] as string;
    }
    const row = select.get(bindings) as { eligible: number | null };
    return Boolean(row.eligible);
  } finally {
    database.close();
  }
}

const authenticationInvalidCanonical: CanonicalInstallationRow = {
  ...healthyCanonical,
  auth_invalid_at: '2026-01-01T00:00:00.000Z',
};

describe('healthyCanonicalGitHubInstallationSql', () => {
  it('handles authentication-invalid canonical rows per recovery mode', () => {
    const fixture: Fixture = {
      association: linkedAssociation,
      canonical: authenticationInvalidCanonical,
    };

    expect(evaluate(healthyCanonicalGitHubInstallationSql(), fixture)).toBe(false);
    expect(
      evaluate(
        healthyCanonicalGitHubInstallationSql({ allowAuthenticationRecovery: false }),
        fixture
      )
    ).toBe(false);
    expect(
      evaluate(
        healthyCanonicalGitHubInstallationSql({ allowAuthenticationRecovery: true }),
        fixture
      )
    ).toBe(true);
  });

  it('accepts a healthy canonical installation in every recovery mode', () => {
    const fixture: Fixture = { association: linkedAssociation, canonical: healthyCanonical };

    expect(evaluate(healthyCanonicalGitHubInstallationSql(), fixture)).toBe(true);
    expect(
      evaluate(
        healthyCanonicalGitHubInstallationSql({ allowAuthenticationRecovery: false }),
        fixture
      )
    ).toBe(true);
    expect(
      evaluate(
        healthyCanonicalGitHubInstallationSql({ allowAuthenticationRecovery: true }),
        fixture
      )
    ).toBe(true);
  });

  it('defaults a missing association app type to standard', () => {
    const association = { ...linkedAssociation, github_app_type: null };
    expect(
      evaluate(healthyCanonicalGitHubInstallationSql(), {
        association,
        canonical: healthyCanonical,
      })
    ).toBe(true);
    expect(
      evaluate(healthyCanonicalGitHubInstallationSql(), {
        association,
        canonical: { ...healthyCanonical, github_app_type: 'lite' },
      })
    ).toBe(false);
  });

  it.each<[string, Fixture]>([
    [
      'a different installation identity',
      {
        association: linkedAssociation,
        canonical: { ...healthyCanonical, installation_id: '200' },
      },
    ],
    [
      'a different app type',
      {
        association: { ...linkedAssociation, github_app_type: 'lite' },
        canonical: healthyCanonical,
      },
    ],
    [
      'a non-active lifecycle state',
      {
        association: linkedAssociation,
        canonical: {
          ...healthyCanonical,
          lifecycle_state: 'unknown',
          suspended_at: null,
          auth_invalid_at: '2026-01-01T00:00:00.000Z',
        },
      },
    ],
    [
      'a suspended installation',
      {
        association: linkedAssociation,
        canonical: {
          ...healthyCanonical,
          suspended_at: '2026-01-01T00:00:00.000Z',
          auth_invalid_at: '2026-01-01T00:00:00.000Z',
        },
      },
    ],
    [
      'a deleted installation',
      {
        association: linkedAssociation,
        canonical: {
          ...healthyCanonical,
          deleted_at: '2026-01-01T00:00:00.000Z',
          auth_invalid_at: '2026-01-01T00:00:00.000Z',
        },
      },
    ],
  ])('rejects %s even when authentication recovery is enabled', (_label, fixture) => {
    expect(
      evaluate(
        healthyCanonicalGitHubInstallationSql({ allowAuthenticationRecovery: true }),
        fixture
      )
    ).toBe(false);
  });
});

describe('canonicalOrLegacyGitHubInstallationSql', () => {
  it.each<[string, Parameters<typeof canonicalOrLegacyGitHubInstallationSql>[0], boolean]>([
    ['default', undefined, false],
    ['disabled', { allowAuthenticationRecovery: false }, false],
    ['enabled', { allowAuthenticationRecovery: true }, true],
  ])(
    'handles an authentication-invalid canonical installation in %s recovery mode',
    (_mode, options, expected) => {
      expect(
        evaluate(canonicalOrLegacyGitHubInstallationSql(options), {
          association: linkedAssociation,
          canonical: authenticationInvalidCanonical,
        })
      ).toBe(expected);
    }
  );

  it('accepts a healthy matching canonical installation in every recovery mode', () => {
    const fixture: Fixture = { association: linkedAssociation, canonical: healthyCanonical };

    expect(evaluate(canonicalOrLegacyGitHubInstallationSql(), fixture)).toBe(true);
    expect(
      evaluate(
        canonicalOrLegacyGitHubInstallationSql({ allowAuthenticationRecovery: false }),
        fixture
      )
    ).toBe(true);
    expect(
      evaluate(
        canonicalOrLegacyGitHubInstallationSql({ allowAuthenticationRecovery: true }),
        fixture
      )
    ).toBe(true);
  });

  it.each([
    ['default', undefined],
    ['disabled', { allowAuthenticationRecovery: false }],
    ['enabled', { allowAuthenticationRecovery: true }],
  ] as const)(
    'accepts an unbound legacy association only without a matching canonical row in %s mode',
    (_mode, options) => {
      expect(
        evaluate(canonicalOrLegacyGitHubInstallationSql(options), {
          association: unboundLegacyAssociation,
        })
      ).toBe(true);
      expect(
        evaluate(canonicalOrLegacyGitHubInstallationSql(options), {
          association: unboundLegacyAssociation,
          canonical: healthyCanonical,
        })
      ).toBe(false);
      expect(
        evaluate(canonicalOrLegacyGitHubInstallationSql(options), {
          association: unboundLegacyAssociation,
          canonical: authenticationInvalidCanonical,
        })
      ).toBe(false);
    }
  );

  it('accepts an unbound legacy association when only another app type is canonical', () => {
    expect(
      evaluate(canonicalOrLegacyGitHubInstallationSql({ allowAuthenticationRecovery: true }), {
        association: unboundLegacyAssociation,
        canonical: { ...healthyCanonical, github_app_type: 'lite' },
      })
    ).toBe(true);
  });

  it('accepts an unbound legacy association when the only canonical row has a different installation identity', () => {
    expect(
      evaluate(canonicalOrLegacyGitHubInstallationSql({ allowAuthenticationRecovery: true }), {
        association: unboundLegacyAssociation,
        canonical: { ...healthyCanonical, installation_id: '200' },
      })
    ).toBe(true);
  });

  it.each<[string, CanonicalInstallationRow]>([
    [
      'suspended',
      {
        ...healthyCanonical,
        lifecycle_state: 'suspended',
        suspended_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    [
      'deleted',
      {
        ...healthyCanonical,
        lifecycle_state: 'deleted',
        deleted_at: '2026-01-01T00:00:00.000Z',
      },
    ],
  ])(
    'rejects an unbound legacy association when the matching canonical row is %s',
    (_label, canonical) => {
      expect(
        evaluate(canonicalOrLegacyGitHubInstallationSql({ allowAuthenticationRecovery: true }), {
          association: unboundLegacyAssociation,
          canonical,
        })
      ).toBe(false);
    }
  );

  it('accepts matching lite canonical installations and rejects unbound lite legacy associations', () => {
    const liteCanonical = { ...healthyCanonical, github_app_type: 'lite' as const };
    const liteLinked = { ...linkedAssociation, github_app_type: 'lite' as const };
    const liteLegacy = { ...unboundLegacyAssociation, github_app_type: 'lite' as const };

    expect(
      evaluate(healthyCanonicalGitHubInstallationSql(), {
        association: liteLinked,
        canonical: liteCanonical,
      })
    ).toBe(true);
    expect(
      evaluate(canonicalOrLegacyGitHubInstallationSql(), {
        association: liteLinked,
        canonical: liteCanonical,
      })
    ).toBe(true);
    expect(
      evaluate(canonicalOrLegacyGitHubInstallationSql(), {
        association: liteLegacy,
        canonical: liteCanonical,
      })
    ).toBe(false);
  });

  it('defaults a missing association app type to standard', () => {
    const linked = { ...linkedAssociation, github_app_type: null };
    const legacy = { ...unboundLegacyAssociation, github_app_type: null };

    expect(
      evaluate(canonicalOrLegacyGitHubInstallationSql(), {
        association: linked,
        canonical: healthyCanonical,
      })
    ).toBe(true);
    expect(
      evaluate(canonicalOrLegacyGitHubInstallationSql(), {
        association: linked,
        canonical: { ...healthyCanonical, github_app_type: 'lite' },
      })
    ).toBe(false);
    expect(
      evaluate(canonicalOrLegacyGitHubInstallationSql(), {
        association: legacy,
        canonical: healthyCanonical,
      })
    ).toBe(false);
    expect(
      evaluate(canonicalOrLegacyGitHubInstallationSql(), {
        association: legacy,
        canonical: { ...healthyCanonical, github_app_type: 'lite' },
      })
    ).toBe(true);
  });

  it.each<[string, Fixture]>([
    [
      'a different installation identity',
      {
        association: linkedAssociation,
        canonical: {
          ...healthyCanonical,
          installation_id: '200',
          auth_invalid_at: '2026-01-01T00:00:00.000Z',
        },
      },
    ],
    [
      'a different app type',
      {
        association: { ...linkedAssociation, github_app_type: 'lite' },
        canonical: authenticationInvalidCanonical,
      },
    ],
    [
      'a non-active lifecycle state',
      {
        association: linkedAssociation,
        canonical: {
          ...healthyCanonical,
          lifecycle_state: 'unknown',
          auth_invalid_at: '2026-01-01T00:00:00.000Z',
        },
      },
    ],
    [
      'a suspended installation',
      {
        association: linkedAssociation,
        canonical: {
          ...healthyCanonical,
          suspended_at: '2026-01-01T00:00:00.000Z',
          auth_invalid_at: '2026-01-01T00:00:00.000Z',
        },
      },
    ],
    [
      'a deleted installation',
      {
        association: linkedAssociation,
        canonical: {
          ...healthyCanonical,
          deleted_at: '2026-01-01T00:00:00.000Z',
          auth_invalid_at: '2026-01-01T00:00:00.000Z',
        },
      },
    ],
  ])('does not let recovery bypass %s', (_label, fixture) => {
    expect(
      evaluate(
        canonicalOrLegacyGitHubInstallationSql({ allowAuthenticationRecovery: true }),
        fixture
      )
    ).toBe(false);
  });
});
