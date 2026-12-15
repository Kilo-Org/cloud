import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  builtInGitHubAppTypeCondition,
  effectiveAppTypeCondition,
  occupiesAnotherGitHubInstallationSlot,
} from './predicates';

describe('occupiesAnotherGitHubInstallationSlot', () => {
  it.each([
    ['built-in then custom', 'standard' as const, 'custom' as const],
    ['custom then built-in', 'custom' as const, 'standard' as const],
  ])(
    'does not let a custom app occupy a built-in slot when %s',
    (_label, existingType, candidateType) => {
      expect(
        occupiesAnotherGitHubInstallationSlot(
          { installationId: '1001', appType: existingType },
          { installationId: '2002', appType: candidateType }
        )
      ).toBe(false);
    }
  );

  it('keeps built-in app type and installation id slots distinct', () => {
    expect(
      occupiesAnotherGitHubInstallationSlot(
        { installationId: '1001', appType: 'standard' },
        { installationId: '2002', appType: 'standard' }
      )
    ).toBe(true);
    expect(
      occupiesAnotherGitHubInstallationSlot(
        { installationId: '1001', appType: 'standard' },
        { installationId: '1001', appType: 'lite' }
      )
    ).toBe(true);
    expect(
      occupiesAnotherGitHubInstallationSlot(
        { installationId: '1001', appType: 'standard' },
        { installationId: '1001', appType: 'standard' }
      )
    ).toBe(false);
  });
});

describe('effectiveAppTypeCondition', () => {
  const dialect = new PgDialect();

  it.each(['lite', 'custom'] as const)(
    'matches %s without falling back to another app type',
    appType => {
      const query = dialect.sqlToQuery(effectiveAppTypeCondition(appType));
      expect(query.sql).toContain('"github_app_type" = $1');
      expect(query.params).toEqual([appType]);
      expect(query.sql).not.toContain('IS NULL');
    }
  );

  it('keeps legacy NULL rows in the standard scope', () => {
    const query = dialect.sqlToQuery(effectiveAppTypeCondition('standard'));
    expect(query.sql).toContain('IS NULL');
    expect(query.params).toEqual([]);
  });
});

describe('builtInGitHubAppTypeCondition', () => {
  const dialect = new PgDialect();

  it('excludes custom rows while keeping legacy NULL rows in scope', () => {
    const query = dialect.sqlToQuery(builtInGitHubAppTypeCondition());
    expect(query.sql).toMatch(/IS DISTINCT FROM 'custom'/);
    expect(query.sql).not.toMatch(/<>\s*'custom'/);
    expect(query.params).toEqual([]);
  });
});
