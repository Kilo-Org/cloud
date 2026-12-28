import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type * as GitLabService from './gitlab-service';

const mockWhere = jest.fn((..._args: unknown[]) => ({
  limit: jest.fn(async () => []),
}));
const mockSelect = jest.fn((..._args: unknown[]) => ({
  from: () => ({ where: mockWhere }),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: (...args: unknown[]) => mockSelect(...args) },
}));

let normalizeInstanceUrl: typeof GitLabService.normalizeInstanceUrl;
let listGitLabRepositories: typeof GitLabService.listGitLabRepositories;
let listGitLabBranches: typeof GitLabService.listGitLabBranches;
let disconnectGitLabIntegration: typeof GitLabService.disconnectGitLabIntegration;
let regenerateWebhookSecret: typeof GitLabService.regenerateWebhookSecret;

beforeAll(async () => {
  ({
    normalizeInstanceUrl,
    listGitLabRepositories,
    listGitLabBranches,
    disconnectGitLabIntegration,
    regenerateWebhookSecret,
  } = await import('./gitlab-service'));
});

describe('normalizeInstanceUrl', () => {
  it('treats undefined as gitlab.com', () => {
    expect(normalizeInstanceUrl(undefined)).toBe('https://gitlab.com');
  });

  it('treats empty string as gitlab.com', () => {
    expect(normalizeInstanceUrl('')).toBe('https://gitlab.com');
  });

  it('strips trailing slashes', () => {
    expect(normalizeInstanceUrl('https://gitlab.example.com/')).toBe('https://gitlab.example.com');
    expect(normalizeInstanceUrl('https://gitlab.example.com///')).toBe(
      'https://gitlab.example.com'
    );
  });

  it('lowercases the URL', () => {
    expect(normalizeInstanceUrl('https://GitLab.Example.COM')).toBe('https://gitlab.example.com');
  });

  it('returns gitlab.com unchanged', () => {
    expect(normalizeInstanceUrl('https://gitlab.com')).toBe('https://gitlab.com');
  });

  it('preserves https self-hosted URLs', () => {
    expect(normalizeInstanceUrl('https://selfhosted.test:3123')).toBe(
      'https://selfhosted.test:3123'
    );
  });

  it('preserves self-hosted base paths', () => {
    expect(normalizeInstanceUrl('https://GitLab.Example.com/gitlab/')).toBe(
      'https://gitlab.example.com/gitlab'
    );
  });

  it('rejects http self-hosted URLs', () => {
    expect(() => normalizeInstanceUrl('http://selfhosted.test:3123')).toThrow('must use https');
  });

  it('rejects unsafe self-hosted URLs', () => {
    expect(() => normalizeInstanceUrl('https://127.0.0.1:8080')).toThrow('host is not allowed');
  });

  it('detects instance URL changes', () => {
    // same instance (both default to gitlab.com)
    expect(normalizeInstanceUrl(undefined)).toBe(normalizeInstanceUrl('https://gitlab.com'));

    // different instances
    expect(normalizeInstanceUrl('https://gitlab.com')).not.toBe(
      normalizeInstanceUrl('https://selfhosted.test:3123')
    );

    // same self-hosted instance with trailing slash difference
    expect(normalizeInstanceUrl('https://selfhosted.test:3123/')).toBe(
      normalizeInstanceUrl('https://selfhosted.test:3123')
    );
  });
});

describe('owned GitLab integration lookups', () => {
  const dialect = new PgDialect();
  const userId = 'user-owner';
  const organizationId = 'organization-owner';
  const integrationId = 'integration-1';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  function lastWhereQuery() {
    const predicate = mockWhere.mock.calls.at(-1)?.[0] as SQL;
    return dialect.sqlToQuery(predicate);
  }

  it('scopes repository listing to the owner, platform, and integration id', async () => {
    await expect(
      listGitLabRepositories({ type: 'user', id: userId }, integrationId, { userId })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'GitLab integration not found',
    });

    const rendered = lastWhereQuery();
    expect(rendered.sql).toContain('"owned_by_user_id" =');
    expect(rendered.sql).not.toContain('"owned_by_organization_id"');
    expect(rendered.sql).toContain('"platform" =');
    expect(rendered.sql).toContain('"id" =');
    expect(rendered.sql).not.toContain('"integration_status"');
    expect(rendered.params).toEqual(expect.arrayContaining([userId, 'gitlab', integrationId]));
  });

  it('scopes branch listing to the owner, platform, and integration id', async () => {
    await expect(
      listGitLabBranches({ type: 'user', id: userId }, integrationId, { userId }, 'group/project')
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'GitLab integration not found',
    });

    const rendered = lastWhereQuery();
    expect(rendered.sql).toContain('"owned_by_user_id" =');
    expect(rendered.sql).toContain('"platform" =');
    expect(rendered.sql).toContain('"id" =');
    expect(rendered.sql).not.toContain('"integration_status"');
    expect(rendered.params).toEqual(expect.arrayContaining([userId, 'gitlab', integrationId]));
  });

  it('scopes disconnect to the organization owner, platform, and active status', async () => {
    await expect(
      disconnectGitLabIntegration({ type: 'org', id: organizationId }, userId)
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'GitLab integration not found',
    });

    const rendered = lastWhereQuery();
    expect(rendered.sql).toContain('"owned_by_organization_id" =');
    expect(rendered.sql).not.toContain('"owned_by_user_id"');
    expect(rendered.sql).toContain('"platform" =');
    expect(rendered.sql).toContain('"integration_status" =');
    expect(rendered.sql).not.toContain('"id" =');
    expect(rendered.params).toEqual(expect.arrayContaining([organizationId, 'gitlab', 'active']));
  });

  it('scopes webhook secret regeneration to the owner, platform, and active status', async () => {
    await expect(regenerateWebhookSecret({ type: 'user', id: userId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'GitLab integration not found',
    });

    const rendered = lastWhereQuery();
    expect(rendered.sql).toContain('"owned_by_user_id" =');
    expect(rendered.sql).toContain('"platform" =');
    expect(rendered.sql).toContain('"integration_status" =');
    expect(rendered.sql).not.toContain('"id" =');
    expect(rendered.params).toEqual(expect.arrayContaining([userId, 'gitlab', 'active']));
  });
});
