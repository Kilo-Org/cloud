import { describe, expect, it } from 'vitest';
import { getWorkerDb } from '@kilocode/db/client';
import {
  GITHUB_PERSONAL_COMMIT_SIGNING_ALLOWLIST_UNAVAILABLE_EVENT,
  buildPersonalCommitSigningMembershipQuery,
  isGitHubPersonalCommitSigningEnabledForUser,
  parseGitHubPersonalCommitSigningOrganizationIds,
  resolveGitHubPersonalCommitSigningAllowlist,
} from './personal-commit-signing';

const ORGANIZATION_A = '11111111-1111-4111-8111-111111111111';
const ORGANIZATION_B = '22222222-2222-4222-8222-222222222222';

describe('isGitHubPersonalCommitSigningEnabledForUser', () => {
  it('disables everyone for an empty, unset, or blank list', () => {
    for (const value of [undefined, '', '   ', ' , ', ',,']) {
      expect(isGitHubPersonalCommitSigningEnabledForUser(value, 'user-1')).toBe(false);
    }
  });

  it('matches one exact id in a trimmed comma-separated list', () => {
    expect(isGitHubPersonalCommitSigningEnabledForUser(' user-1, user-2 ', 'user-1')).toBe(true);
    expect(isGitHubPersonalCommitSigningEnabledForUser('user-10', 'user-1')).toBe(false);
    expect(isGitHubPersonalCommitSigningEnabledForUser('prefix-user-1', 'user-1')).toBe(false);
  });

  it('enables every user only for the exact wildcard', () => {
    expect(isGitHubPersonalCommitSigningEnabledForUser('*', 'user-1')).toBe(true);
    expect(isGitHubPersonalCommitSigningEnabledForUser('user-0,*', 'user-1')).toBe(true);
    expect(isGitHubPersonalCommitSigningEnabledForUser('**', 'user-1')).toBe(false);
  });
});

describe('parseGitHubPersonalCommitSigningOrganizationIds', () => {
  it('reads trimmed UUIDs and normalizes their case', () => {
    const parsed = parseGitHubPersonalCommitSigningOrganizationIds(
      ` ${ORGANIZATION_A.toUpperCase()} , ${ORGANIZATION_B} ,, `
    );
    expect([...parsed]).toEqual([ORGANIZATION_A, ORGANIZATION_B]);
  });

  it('drops blank, malformed, and wildcard entries', () => {
    expect(
      parseGitHubPersonalCommitSigningOrganizationIds(
        `*, not-a-uuid, ${ORGANIZATION_A}0, {${ORGANIZATION_A}}, organization-1`
      ).size
    ).toBe(0);
    expect(parseGitHubPersonalCommitSigningOrganizationIds(`*`).size).toBe(0);
  });

  it('returns no organization for an unset or blank value', () => {
    for (const value of [undefined, null, '', '   ', ' , ']) {
      expect(parseGitHubPersonalCommitSigningOrganizationIds(value).size).toBe(0);
    }
  });
});

describe('buildPersonalCommitSigningMembershipQuery', () => {
  it('joins live organizations and filters by user and allowlisted organization', () => {
    const query = buildPersonalCommitSigningMembershipQuery(
      getWorkerDb('postgres://query-builder'),
      'user-1',
      [ORGANIZATION_A]
    ).toSQL();

    expect(query.sql).toContain('inner join "organizations"');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.params).toContain('user-1');
    expect(query.params).toContain(ORGANIZATION_A);
  });

  it('shares the unavailable allowlist event name', () => {
    expect(GITHUB_PERSONAL_COMMIT_SIGNING_ALLOWLIST_UNAVAILABLE_EVENT).toBe(
      'github_personal_commit_signing_allowlist_unavailable'
    );
  });
});

describe('resolveGitHubPersonalCommitSigningAllowlist', () => {
  it('enables a listed user without consulting organizations', () => {
    expect(
      resolveGitHubPersonalCommitSigningAllowlist({
        enabledUserIds: 'user-1',
        enabledOrganizationIds: 'not-a-uuid',
        kiloUserId: 'user-1',
      })
    ).toEqual({ decision: 'enabled' });
    expect(
      resolveGitHubPersonalCommitSigningAllowlist({
        enabledUserIds: '*',
        enabledOrganizationIds: undefined,
        kiloUserId: 'user-1',
      })
    ).toEqual({ decision: 'enabled' });
  });

  it('disables everyone when no valid organization is enrolled', () => {
    for (const enabledOrganizationIds of [undefined, '', '*', 'organization-1', ' , ']) {
      expect(
        resolveGitHubPersonalCommitSigningAllowlist({
          enabledUserIds: 'another-user',
          enabledOrganizationIds,
          kiloUserId: 'user-1',
        })
      ).toEqual({ decision: 'disabled' });
    }
  });

  it('asks for a membership check when an organization is enrolled', () => {
    expect(
      resolveGitHubPersonalCommitSigningAllowlist({
        enabledUserIds: 'another-user',
        enabledOrganizationIds: `not-a-uuid, ${ORGANIZATION_A}`,
        kiloUserId: 'user-1',
      })
    ).toEqual({ decision: 'organization_membership', organizationIds: [ORGANIZATION_A] });
  });
});
