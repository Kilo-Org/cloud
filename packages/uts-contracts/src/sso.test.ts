import { describe, expect, it } from 'vitest';
import {
  UTS_SSO_MAX_CONNECTIONS,
  UTS_SSO_MAX_VERIFIED_DOMAINS,
  UTS_SSO_RESOLVE_PATH,
  UTS_SSO_RESOLVE_SCOPE,
  UtsSsoMisconfiguredReasonSchema,
  UtsSsoResolveRequestSchema,
  UtsSsoResolveResponseSchema,
} from './sso';

const ok = {
  outcome: 'ok' as const,
  appOrganizationId: '3d594650-3436-4d3f-9c1d-0f7b6f9a1f2e',
  orgName: 'Acme',
  workosOrganizationId: 'org_01HXYZ',
  workosConnectionIds: ['conn_abc123'],
  workosConnectionId: 'conn_abc123',
  verifiedDomains: ['acme.example'],
  enforcement: 'required' as const,
};

describe('the SSO resolve contract', () => {
  it('names the resolve scope and path UTS calls', () => {
    expect(UTS_SSO_RESOLVE_SCOPE).toBe('web:uts-sso.resolve');
    expect(UTS_SSO_RESOLVE_PATH).toBe('/api/internal/uts/sso/resolve');
  });

  it('carries at most sixteen connections and one hundred verified domains', () => {
    expect(UTS_SSO_MAX_CONNECTIONS).toBe(16);
    expect(UTS_SSO_MAX_VERIFIED_DOMAINS).toBe(100);
  });

  it('accepts the three lookups UTS makes', () => {
    expect(UtsSsoResolveRequestSchema.parse({ kind: 'domain', domain: 'acme.example' })).toEqual({
      kind: 'domain',
      domain: 'acme.example',
    });
    expect(
      UtsSsoResolveRequestSchema.parse({ kind: 'connection', workosConnectionId: 'conn_abc123' })
    ).toEqual({ kind: 'connection', workosConnectionId: 'conn_abc123' });
    expect(
      UtsSsoResolveRequestSchema.parse({
        kind: 'organization',
        appOrganizationId: ok.appOrganizationId,
      })
    ).toEqual({ kind: 'organization', appOrganizationId: ok.appOrganizationId });
  });

  it.each([
    ['an unknown kind', { kind: 'email', domain: 'acme.example' }],
    ['an unnormalized domain', { kind: 'domain', domain: 'Acme.Example' }],
    ['a domain without a dot', { kind: 'domain', domain: 'acme' }],
    [
      'a WorkOS organization id where a connection belongs',
      {
        kind: 'connection',
        workosConnectionId: 'org_01HXYZ',
      },
    ],
    ['a non-uuid app organization id', { kind: 'organization', appOrganizationId: 'acme' }],
    ['an unknown field', { kind: 'domain', domain: 'acme.example', appOrganizationId: 'x' }],
  ])('refuses %s', (_label, body) => {
    expect(UtsSsoResolveRequestSchema.safeParse(body).success).toBe(false);
  });

  it('accepts the whole authority with one connection and with none named', () => {
    expect(UtsSsoResolveResponseSchema.parse(ok)).toEqual(ok);
    expect(
      UtsSsoResolveResponseSchema.parse({
        ...ok,
        workosConnectionIds: ['conn_abc123', 'conn_def456'],
        workosConnectionId: null,
        enforcement: 'optional',
      })
    ).toMatchObject({ workosConnectionId: null, enforcement: 'optional' });
  });

  it.each([
    ['no policy claims it', { outcome: 'not_found' }],
    ['the policy is misconfigured', { outcome: 'misconfigured', reason: 'ambiguous_domain' }],
    ['the read failed', { outcome: 'retry' }],
  ])('accepts the answer when %s', (_label, answer) => {
    expect(UtsSsoResolveResponseSchema.parse(answer)).toEqual(answer);
  });

  it('carries the organization authority version on an ok answer and refuses an invalid one', () => {
    expect(
      UtsSsoResolveResponseSchema.parse({ ...ok, organization_authority_version: 0 })
    ).toMatchObject({ organization_authority_version: 0 });
    expect(
      UtsSsoResolveResponseSchema.parse({ ...ok, organization_authority_version: 42 })
    ).toMatchObject({ organization_authority_version: 42 });
    for (const organization_authority_version of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '7']) {
      expect(
        UtsSsoResolveResponseSchema.safeParse({ ...ok, organization_authority_version }).success
      ).toBe(false);
    }
    // No account is named by this lookup, so a user authority version never belongs here.
    expect(UtsSsoResolveResponseSchema.safeParse({ ...ok, authority_version: 7 }).success).toBe(
      false
    );
    expect(
      UtsSsoResolveResponseSchema.safeParse({
        outcome: 'not_found',
        organization_authority_version: 0,
      }).success
    ).toBe(false);
  });

  it('refuses each misconfiguration reason the app decides', () => {
    for (const reason of [
      'organization_not_found',
      'deleted_parent',
      'conflicting_child_policy',
      'unsupported_nested_parent',
      'invalid_domain',
      'domain_unclaimed',
      'ambiguous_domain',
      'multiple_connections',
      'domain_not_workos_verified',
      'workos_organization_missing',
      'connection_organization_mismatch',
    ]) {
      expect(UtsSsoMisconfiguredReasonSchema.parse(reason)).toBe(reason);
    }
    expect(UtsSsoMisconfiguredReasonSchema.safeParse('sso_denied').success).toBe(false);
  });

  it('refuses an unbounded provider fact and an unknown enforcement', () => {
    expect(
      UtsSsoResolveResponseSchema.safeParse({
        ...ok,
        workosConnectionIds: Array.from({ length: 17 }, (_value, index) => `conn_aaaaa${index}`),
      }).success
    ).toBe(false);
    expect(
      UtsSsoResolveResponseSchema.safeParse({
        ...ok,
        verifiedDomains: Array.from({ length: 101 }, (_value, index) => `d${index}.example`),
      }).success
    ).toBe(false);
    expect(UtsSsoResolveResponseSchema.safeParse({ ...ok, enforcement: 'always' }).success).toBe(
      false
    );
    expect(UtsSsoResolveResponseSchema.safeParse({ ...ok, orgName: '' }).success).toBe(false);
    expect(
      UtsSsoResolveResponseSchema.safeParse({
        outcome: 'ok',
        appOrganizationId: ok.appOrganizationId,
      }).success
    ).toBe(false);
  });
});
