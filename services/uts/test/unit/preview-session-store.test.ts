import type * as UtsContracts from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  inspectPreviewEntry,
  issuePreviewSession,
  verifyPreviewSession,
} from '../../src/local-credentials/preview-session-store';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { fakeDatabase, type Query, type QueryResponder } from '../fake-database-support';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT = 'oauth/test-user';
const SESSION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONNECTION = 'conn-1';
const WORKOS_ORG = 'workos-org-1';
const HOST = 'app.preview.example:8443';
const HASH = Buffer.alloc(32, 1);
const RESOURCE = `preview/workspace_${SESSION}/3000`;

const binding = {
  targetId: `workspace_${SESSION}`,
  port: 3000,
  host: HOST,
  provider: 'vercel',
  logicalSandboxId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  allocationRef: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
};

const authority: OrgAuthorityAnswer = {
  kind: 'member',
  organization: {
    id: ORG,
    name: 'Acme',
    role: 'member',
    ssoEnforcement: 'required',
  },
  sso: {
    kind: 'ok',
    appOrganizationId: ORG,
    orgName: 'Acme',
    workosOrganizationId: WORKOS_ORG,
    workosConnectionIds: [CONNECTION],
    workosConnectionId: CONNECTION,
    verifiedDomains: ['acme.example'],
    enforcement: 'required',
  },
};

const database = (respond: QueryResponder = () => undefined) =>
  fakeDatabase(respond, { emptyRows: true });

const isFenceProbe = (query: Query) => query.text.toLowerCase().includes('as fenced');
const isSubjectLock = (query: Query) => query.text.includes('pg_try_advisory_xact_lock_shared');
const isBrowserSessionOnlySelect = (query: Query) =>
  query.text.includes('from "uts"."browser_sessions"');
const isJoinedPreviewSelect = (query: Query) =>
  query.text.includes('from "uts"."preview_sessions"') &&
  query.text.includes('join "uts"."browser_sessions"');
const isTicketIdentifierSelect = (query: Query) =>
  query.text.includes('from "uts"."tickets"') &&
  !query.text.includes('join "uts"."browser_sessions"');
const isInspectJoinedSelect = (query: Query) =>
  query.text.includes('from "uts"."tickets"') &&
  query.text.includes('join "uts"."browser_sessions"');

function fenceResponder(query: Query): unknown[] | undefined {
  if (isSubjectLock(query)) return [{ locked: true }];
  if (isFenceProbe(query)) return [{ fenced: false }];
  return undefined;
}

function joinedRowValues(ssoConnectionId: string | null, ssoOrganizationId: string | null) {
  return [
    binding,
    2_000_000_000,
    1_700_000_000,
    ORG,
    ACCOUNT,
    SESSION,
    ssoConnectionId,
    ssoOrganizationId,
  ];
}

function inspectRowValues(ssoConnectionId: string | null, ssoOrganizationId: string | null) {
  return [ORG, ACCOUNT, SESSION, ssoConnectionId, ssoOrganizationId];
}

describe('preview session SSO verification', () => {
  it('verifies against the joined browser session proof without re-querying', async () => {
    const { db, queries } = database(query => {
      if (isJoinedPreviewSelect(query)) return [joinedRowValues(CONNECTION, WORKOS_ORG)];
      return fenceResponder(query);
    });

    const claims = await verifyPreviewSession(
      db,
      HASH,
      HOST,
      authority,
      { accountId: ACCOUNT, orgId: ORG },
      undefined
    );

    expect(claims).not.toBeNull();
    expect(claims?.userId).toBe(ACCOUNT);
    expect(claims?.organizationId).toBe(ORG);
    expect(claims?.parentSid).toBe(SESSION);
    expect(queries.filter(isBrowserSessionOnlySelect)).toHaveLength(0);
  });

  it('rejects a session whose joined SSO proof names another organization', async () => {
    const { db } = database(query => {
      if (isJoinedPreviewSelect(query)) return [joinedRowValues(CONNECTION, 'workos-other-org')];
      return fenceResponder(query);
    });

    await expect(
      verifyPreviewSession(db, HASH, HOST, authority, { accountId: ACCOUNT, orgId: ORG }, undefined)
    ).resolves.toBeNull();
  });

  it('inspects mutable session state only after locking selected-org authority', async () => {
    const { db, queries } = database(query => {
      if (isTicketIdentifierSelect(query)) return [[ACCOUNT, ORG]];
      if (isInspectJoinedSelect(query)) return [inspectRowValues(CONNECTION, WORKOS_ORG)];
      return fenceResponder(query);
    });

    const owner = await inspectPreviewEntry(db, HASH, RESOURCE, authority);

    expect(owner).toEqual({ userId: ACCOUNT, organizationId: ORG });
    expect(queries.filter(isBrowserSessionOnlySelect)).toHaveLength(0);
    expect(queries.filter(isTicketIdentifierSelect)).toHaveLength(1);
    expect(queries.filter(isInspectJoinedSelect)).toHaveLength(1);
    expect(queries.filter(isSubjectLock)).toHaveLength(1);
    expect(queries.filter(isFenceProbe)).toHaveLength(1);
    const identifiers = queries.findIndex(isTicketIdentifierSelect);
    const lock = queries.findIndex(isSubjectLock);
    const fence = queries.findIndex(isFenceProbe);
    const joined = queries.findIndex(isInspectJoinedSelect);
    expect(identifiers).toBeLessThan(lock);
    expect(lock).toBeLessThan(fence);
    expect(fence).toBeLessThan(joined);
    const joinedSql = queries[joined].text;
    expect(joinedSql).not.toContain('subject_cutoff');
    expect(joinedSql).toContain('"accounts"."revoked_before"');
  });

  it('skips the duplicate ticket identifier query when given a prefetched binding', async () => {
    const { db, queries } = database(query => {
      if (isInspectJoinedSelect(query)) return [inspectRowValues(CONNECTION, WORKOS_ORG)];
      return fenceResponder(query);
    });

    const owner = await inspectPreviewEntry(db, HASH, RESOURCE, authority, undefined, undefined, {
      accountId: ACCOUNT,
      orgId: ORG,
    });

    expect(owner).toEqual({ userId: ACCOUNT, organizationId: ORG });
    expect(queries.filter(isTicketIdentifierSelect)).toHaveLength(0);
    expect(queries.filter(isInspectJoinedSelect)).toHaveLength(1);
    expect(queries.filter(isSubjectLock)).toHaveLength(1);
    expect(queries.filter(isFenceProbe)).toHaveLength(1);
    const lock = queries.findIndex(isSubjectLock);
    const joined = queries.findIndex(isInspectJoinedSelect);
    expect(lock).toBeLessThan(joined);
  });

  it('rejects a joined inspect row that does not match the prefetched binding', async () => {
    const { db, queries } = database(query => {
      if (isInspectJoinedSelect(query)) return [inspectRowValues(CONNECTION, WORKOS_ORG)];
      return fenceResponder(query);
    });

    await expect(
      inspectPreviewEntry(db, HASH, RESOURCE, authority, undefined, undefined, {
        accountId: 'oauth/other-user',
        orgId: ORG,
      })
    ).resolves.toBeNull();
    expect(queries.filter(isTicketIdentifierSelect)).toHaveLength(0);
    expect(queries.filter(isInspectJoinedSelect)).toHaveLength(1);
  });

  it('surfaces the retryable authority hold before reading mutable session state', async () => {
    const { db, queries } = database(query => {
      if (isTicketIdentifierSelect(query)) return [[ACCOUNT, ORG]];
      if (isInspectJoinedSelect(query)) return [inspectRowValues(CONNECTION, WORKOS_ORG)];
      if (isSubjectLock(query)) return [{ locked: true }];
      if (isFenceProbe(query)) return [{ fenced: true }];
      return undefined;
    });

    await expect(inspectPreviewEntry(db, HASH, RESOURCE, authority)).rejects.toMatchObject({
      failure: 'retryable',
    });
    expect(queries.filter(isTicketIdentifierSelect)).toHaveLength(1);
    expect(queries.filter(isInspectJoinedSelect)).toHaveLength(0);
  });

  it('fails closed when the joined session SSO proof is missing', async () => {
    const { db } = database(query => {
      if (isTicketIdentifierSelect(query)) return [[ACCOUNT, ORG]];
      if (isInspectJoinedSelect(query)) return [inspectRowValues(null, null)];
      return fenceResponder(query);
    });

    await expect(inspectPreviewEntry(db, HASH, RESOURCE, authority)).resolves.toBeNull();
  });

  it('issues a preview session with one ticket lock, one authority fence, and both audit events', async () => {
    const requestTime = '2026-12-19 12:00:00+00';
    const expiry = 1_800_000_000;
    const { db, queries } = database(query => {
      if (query.text.includes('for update')) return [[requestTime, ACCOUNT, ORG, SESSION]];
      if (query.text.includes('from "uts"."browser_sessions"'))
        return [[SESSION, CONNECTION, WORKOS_ORG, requestTime, expiry]];
      if (query.text.includes('update "uts"."tickets"')) return [['consumed']];
      return fenceResponder(query);
    });

    await expect(
      issuePreviewSession(db, 'development', HASH, Buffer.alloc(32, 2), binding, authority)
    ).resolves.toBe(expiry);

    expect(queries.filter(q => q.text.includes('for update'))).toHaveLength(1);
    expect(queries.filter(isSubjectLock)).toHaveLength(1);
    expect(queries.filter(isFenceProbe)).toHaveLength(1);
    expect(queries.filter(q => q.text.includes('from "uts"."browser_sessions"'))).toHaveLength(1);
    expect(queries.filter(q => q.text.includes('join "uts"."tickets"'))).toHaveLength(0);
    expect(queries.filter(q => q.text.includes('update "uts"."tickets"'))).toHaveLength(1);
    const audits = queries.filter(q => q.text.includes('audit_events'));
    expect(audits).toHaveLength(2);
    expect(audits.some(q => q.params.includes('ai.kilo.uts.ticket.redeemed'))).toBe(true);
    expect(audits.some(q => q.params.includes('ai.kilo.uts.preview_session.issued'))).toBe(true);
    expect(queries.some(q => q.params.includes('cloud-agent-preview'))).toBe(true);
    expect(
      audits.some(q =>
        q.params.some(p => typeof p === 'string' && p.includes('"audience":"cloud-agent-preview"'))
      )
    ).toBe(true);
  });

  it('derives the matched and audited preview audience from the shared contract', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => ({
      ...(await importOriginal<typeof UtsContracts>()),
      UTS_PREVIEW_TICKET_AUDIENCE: 'sentinel-preview-audience',
    }));
    try {
      const fresh = await import('../../src/local-credentials/preview-session-store');
      const requestTime = '2026-12-19 12:00:00+00';
      const expiry = 1_800_000_000;
      const { db, queries } = database(query => {
        if (query.text.includes('for update')) return [[requestTime, ACCOUNT, ORG, SESSION]];
        if (query.text.includes('from "uts"."browser_sessions"'))
          return [[SESSION, CONNECTION, WORKOS_ORG, requestTime, expiry]];
        if (query.text.includes('update "uts"."tickets"')) return [['consumed']];
        return fenceResponder(query);
      });

      await fresh.issuePreviewSession(
        db,
        'development',
        HASH,
        Buffer.alloc(32, 2),
        binding,
        authority
      );

      expect(queries.some(q => q.params.includes('sentinel-preview-audience'))).toBe(true);
      const audits = queries.filter(q => q.text.includes('audit_events'));
      expect(
        audits.some(q =>
          q.params.some(
            p => typeof p === 'string' && p.includes('"audience":"sentinel-preview-audience"')
          )
        )
      ).toBe(true);
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });

  it('enforces the role rule from the canonical preview scope registry entry', async () => {
    vi.resetModules();
    const sentinel = 'sentinel-preview-scope';
    vi.doMock('@kilocode/uts-contracts', async importOriginal => {
      const original = await importOriginal<typeof UtsContracts>();
      return {
        ...original,
        CLOUD_AGENT_NEXT_SESSIONS_PREVIEW_SCOPE: sentinel,
        utsScopeEntry: (scope: string) =>
          scope === sentinel
            ? {
                ...original.UTS_SCOPE_REGISTRY[original.CLOUD_AGENT_NEXT_SESSIONS_PREVIEW_SCOPE],
                subjects: { kind: 'org_member', roles: ['owner'] as const },
              }
            : original.utsScopeEntry(scope),
      };
    });
    try {
      const fresh = await import('../../src/local-credentials/preview-session-store');
      const { db } = database(query => {
        if (isJoinedPreviewSelect(query)) return [joinedRowValues(CONNECTION, WORKOS_ORG)];
        return fenceResponder(query);
      });

      await expect(
        fresh.verifyPreviewSession(
          db,
          HASH,
          HOST,
          authority,
          { accountId: ACCOUNT, orgId: ORG },
          undefined
        )
      ).resolves.toBeNull();
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });

  it('fails closed when the canonical preview scope is missing from the registry', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => {
      const original = await importOriginal<typeof UtsContracts>();
      return {
        ...original,
        utsScopeEntry: (scope: string) =>
          scope === original.CLOUD_AGENT_NEXT_SESSIONS_PREVIEW_SCOPE
            ? null
            : original.utsScopeEntry(scope),
      };
    });
    try {
      const fresh = await import('../../src/local-credentials/preview-session-store');
      const { db } = database(query => {
        if (isJoinedPreviewSelect(query)) return [joinedRowValues(CONNECTION, WORKOS_ORG)];
        return fenceResponder(query);
      });

      await expect(
        fresh.verifyPreviewSession(
          db,
          HASH,
          HOST,
          authority,
          { accountId: ACCOUNT, orgId: ORG },
          undefined
        )
      ).resolves.toBeNull();
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });

  it('honors personal-domain SSO mode for personal preview inspect, issue, and verify (observe allows with telemetry, enforce blocks)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const domainSso = {
      kind: 'ok' as const,
      appOrganizationId: ORG,
      orgName: 'Acme',
      workosOrganizationId: WORKOS_ORG,
      workosConnectionIds: [CONNECTION],
      workosConnectionId: CONNECTION,
      verifiedDomains: ['acme.example'],
      enforcement: 'required' as const,
    };
    const requestTime = '2026-12-19 12:00:00+00';
    const expiry = 1_800_000_000;
    try {
      const inspectDb = () =>
        database(query => {
          if (isTicketIdentifierSelect(query)) return [[ACCOUNT, null]];
          if (isInspectJoinedSelect(query)) return [[null, ACCOUNT, SESSION, null, null]];
          return fenceResponder(query);
        });
      await expect(
        inspectPreviewEntry(inspectDb().db, HASH, RESOURCE, null, null, {
          mode: 'observe',
          sessionSso: null,
          domainSso,
        })
      ).resolves.toEqual({ userId: ACCOUNT });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'preview_session',
        mode: 'observe',
        hasProof: false,
      });

      warn.mockClear();
      await expect(
        inspectPreviewEntry(inspectDb().db, HASH, RESOURCE, null, null, {
          mode: 'enforce',
          sessionSso: null,
          domainSso,
        })
      ).resolves.toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);

      warn.mockClear();
      const issueDb = () =>
        database(query => {
          if (query.text.includes('for update')) return [[requestTime, ACCOUNT, null, SESSION]];
          if (query.text.includes('from "uts"."browser_sessions"'))
            return [[SESSION, null, null, requestTime, expiry]];
          if (query.text.includes('update "uts"."tickets"')) return [['consumed']];
          return fenceResponder(query);
        });
      await expect(
        issuePreviewSession(
          issueDb().db,
          'development',
          HASH,
          Buffer.alloc(32, 2),
          binding,
          null,
          null,
          { mode: 'enforce', sessionSso: null, domainSso }
        )
      ).resolves.toBeNull();

      const verifyDb = () =>
        database(query => {
          if (isJoinedPreviewSelect(query)) {
            return [[binding, 2_000_000_000, 1_700_000_000, null, ACCOUNT, SESSION, null, null]];
          }
          return fenceResponder(query);
        });
      await expect(
        verifyPreviewSession(
          verifyDb().db,
          HASH,
          HOST,
          null,
          { accountId: ACCOUNT, orgId: null },
          null,
          { mode: 'observe', sessionSso: null, domainSso }
        )
      ).resolves.toMatchObject({ userId: ACCOUNT });
      await expect(
        verifyPreviewSession(
          verifyDb().db,
          HASH,
          HOST,
          null,
          { accountId: ACCOUNT, orgId: null },
          null,
          { mode: 'enforce', sessionSso: null, domainSso }
        )
      ).resolves.toBeNull();
    } finally {
      warn.mockRestore();
    }
  });
});
