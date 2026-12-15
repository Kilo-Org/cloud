import { describe, expect, it, vi } from 'vitest';

import {
  classifyLegacySessionEvidence,
  classifySessionSyncIdentityResponse,
  decideLegacyFallback,
  resolveWithLegacyFallback,
  type HostedSessionLookupOutcome,
  type LegacySessionRowView,
} from './hosted-session-identity';

const tenant = { type: 'user' as const, id: 'user-1' };
const orgTenant = { type: 'organization' as const, id: '11111111-1111-4111-8111-111111111111' };

const localRow: LegacySessionRowView = {
  sessionId: 'ses_local',
  kiloUserId: 'user-1',
  organizationId: null,
  cloudAgentSessionId: null,
  cloudAgentSessionScopeId: null,
  cloudAgentWorktreeId: null,
  parentSessionId: null,
};

const hostedRow: LegacySessionRowView = {
  ...localRow,
  sessionId: 'ses_hosted',
  cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
};

const summary = {
  sessionID: 'ses_hosted',
  tenant,
  title: 'Chat',
  status: 'idle',
  statusUpdatedAt: null,
  createdAt: 1,
  updatedAt: 2,
  lastActivityAt: 3,
  cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
  createdOnPlatform: 'cloud-agent-web',
};

const resolvedOutcome: HostedSessionLookupOutcome = {
  kind: 'resolved',
  identity: {
    kiloSessionId: 'ses_hosted',
    cloudAgentSessionId: summary.cloudAgentSessionId,
    creatorUserId: 'user-1',
    tenant,
    cloudAgentSessionScopeId: null,
    lineage: { kind: 'standalone' },
  },
};

describe('legacy fallback truth table', () => {
  it('classifies local CLI, hosted and historical rows', () => {
    expect(classifyLegacySessionEvidence(null)).toEqual({ kind: 'absent' });
    expect(classifyLegacySessionEvidence(localRow)).toEqual({ kind: 'local_cli', row: localRow });
    expect(classifyLegacySessionEvidence(hostedRow)).toEqual({
      kind: 'unconfirmed',
      row: hostedRow,
    });
    expect(classifyLegacySessionEvidence(hostedRow, { historicalEvidence: true })).toEqual({
      kind: 'confirmed_historical',
      row: hostedRow,
    });
    expect(
      classifyLegacySessionEvidence(
        { ...localRow, cloudAgentSessionScopeId: 'workspace_22222222-2222-4222-8222-222222222222' },
        { historicalEvidence: false }
      )
    ).toMatchObject({ kind: 'unconfirmed' });
  });

  it.each([
    ['deleted', { kind: 'deleted', source: 'session_sync' } as HostedSessionLookupOutcome],
    ['retiring', { kind: 'retiring', source: 'worktree' } as HostedSessionLookupOutcome],
    ['wrong_tenant', { kind: 'wrong_tenant' } as HostedSessionLookupOutcome],
    ['wrong_creator', { kind: 'wrong_creator' } as HostedSessionLookupOutcome],
    ['revoked', { kind: 'revoked' } as HostedSessionLookupOutcome],
    [
      'conflict',
      { kind: 'conflict', reason: 'identifier_pair_mismatch' } as HostedSessionLookupOutcome,
    ],
    ['unavailable', { kind: 'unavailable', reason: 'timeout' } as HostedSessionLookupOutcome],
  ])(
    'forbids fallback on an authoritative %s result, even with a local or historical row',
    (reason, outcome) => {
      for (const evidence of [
        classifyLegacySessionEvidence(localRow),
        classifyLegacySessionEvidence(hostedRow, { historicalEvidence: true }),
        classifyLegacySessionEvidence(hostedRow),
        { kind: 'absent' } as const,
      ]) {
        expect(decideLegacyFallback(outcome, evidence)).toEqual({ allow: false, reason });
      }
    }
  );

  it('never treats an authoritative resolution as a fallback', () => {
    expect(decideLegacyFallback(resolvedOutcome, classifyLegacySessionEvidence(localRow))).toEqual({
      allow: false,
      reason: 'authoritative_resolved',
    });
  });

  it('allows local CLI and independently confirmed historical rows only for an unknown session', () => {
    const unknown: HostedSessionLookupOutcome = { kind: 'unknown' };
    expect(decideLegacyFallback(unknown, classifyLegacySessionEvidence(localRow))).toEqual({
      allow: true,
      basis: 'confirmed_local_cli',
      row: localRow,
    });
    expect(
      decideLegacyFallback(
        unknown,
        classifyLegacySessionEvidence(hostedRow, { historicalEvidence: true })
      )
    ).toEqual({ allow: true, basis: 'confirmed_historical', row: hostedRow });
    expect(decideLegacyFallback(unknown, classifyLegacySessionEvidence(hostedRow))).toEqual({
      allow: false,
      reason: 'unknown_without_historical_evidence',
    });
    expect(decideLegacyFallback(unknown, { kind: 'absent' })).toEqual({
      allow: false,
      reason: 'unknown_without_historical_evidence',
    });
  });
});

describe('resolveWithLegacyFallback', () => {
  it('does not read the legacy row when the authoritative result denies or is unavailable', async () => {
    const readLegacy = vi.fn(async () => ({ legacy: 'row', view: localRow }));
    for (const outcome of [
      { kind: 'deleted', source: 'session_sync' } as const,
      { kind: 'retiring', source: 'worktree' } as const,
      { kind: 'wrong_tenant' } as const,
      { kind: 'wrong_creator' } as const,
      { kind: 'revoked' } as const,
      { kind: 'conflict', reason: 'identifier_pair_mismatch' } as const,
      { kind: 'unavailable', reason: 'timeout' } as const,
    ]) {
      await expect(
        resolveWithLegacyFallback({
          authoritative: async () => outcome,
          readLegacy,
        })
      ).resolves.toEqual({ status: 'denied', reason: outcome.kind });
    }
    expect(readLegacy).not.toHaveBeenCalled();
  });

  it('maps a thrown authoritative read to unavailable without fallback', async () => {
    const readLegacy = vi.fn(async () => ({ legacy: 'row', view: localRow }));
    await expect(
      resolveWithLegacyFallback({
        authoritative: async () => {
          throw new Error('offline');
        },
        readLegacy,
      })
    ).resolves.toEqual({ status: 'denied', reason: 'unavailable' });
    expect(readLegacy).not.toHaveBeenCalled();
  });

  it('returns the authoritative identity without touching legacy', async () => {
    const readLegacy = vi.fn(async () => ({ legacy: 'row', view: localRow }));
    await expect(
      resolveWithLegacyFallback({
        authoritative: async () => resolvedOutcome,
        readLegacy,
      })
    ).resolves.toEqual({ status: 'resolved', identity: resolvedOutcome.identity });
    expect(readLegacy).not.toHaveBeenCalled();
  });

  it('allows a local CLI legacy row after an unknown resolution', async () => {
    await expect(
      resolveWithLegacyFallback({
        authoritative: async () => ({ kind: 'unknown' }),
        readLegacy: async () => ({ legacy: 'local-row', view: localRow }),
      })
    ).resolves.toEqual({
      status: 'fallback',
      basis: 'confirmed_local_cli',
      legacy: 'local-row',
    });
  });

  it('requires independent historical evidence for an unknown hosted legacy row', async () => {
    await expect(
      resolveWithLegacyFallback({
        authoritative: async () => ({ kind: 'unknown' }),
        readLegacy: async () => ({ legacy: 'hosted-row', view: hostedRow }),
      })
    ).resolves.toEqual({ status: 'denied', reason: 'unknown_without_historical_evidence' });
    await expect(
      resolveWithLegacyFallback({
        authoritative: async () => ({ kind: 'unknown' }),
        readLegacy: async () => ({ legacy: 'hosted-row', view: hostedRow }),
        historicalEvidence: true,
      })
    ).resolves.toEqual({
      status: 'fallback',
      basis: 'confirmed_historical',
      legacy: 'hosted-row',
    });
  });

  it('denies when the legacy read fails', async () => {
    await expect(
      resolveWithLegacyFallback({
        authoritative: async () => ({ kind: 'unknown' }),
        readLegacy: async () => {
          throw new Error('db offline');
        },
      })
    ).resolves.toEqual({ status: 'denied', reason: 'unavailable' });
  });
});

describe('classifySessionSyncIdentityResponse', () => {
  it('maps live personal and organization identities with their summary', () => {
    const outcome = classifySessionSyncIdentityResponse({
      response: { outcome: 'live', summary, lineage: { kind: 'hosted' } },
      expected: { creatorUserId: 'user-1', sessionId: 'ses_hosted' },
    });
    expect(outcome).toMatchObject({
      kind: 'resolved',
      identity: {
        kiloSessionId: 'ses_hosted',
        cloudAgentSessionId: summary.cloudAgentSessionId,
        tenant,
        lineage: { kind: 'standalone' },
        summary,
      },
    });
    const org = classifySessionSyncIdentityResponse({
      response: {
        outcome: 'live',
        summary: { ...summary, tenant: orgTenant },
        lineage: { kind: 'hosted' },
      },
      expected: {
        creatorUserId: 'user-1',
        cloudAgentSessionId: summary.cloudAgentSessionId,
        tenant: orgTenant,
      },
    });
    expect(org).toMatchObject({ kind: 'resolved', identity: { tenant: orgTenant } });
  });

  it('maps descendant lineage and tenant, conflict, deleted and missing outcomes', () => {
    expect(
      classifySessionSyncIdentityResponse({
        response: {
          outcome: 'live',
          summary: { ...summary, sessionID: 'ses_child', cloudAgentSessionId: null },
          lineage: {
            kind: 'descendant',
            parentSessionId: 'ses_parent',
            rootCloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          },
        },
        expected: { creatorUserId: 'user-1', sessionId: 'ses_child' },
      })
    ).toMatchObject({
      kind: 'resolved',
      identity: {
        kiloSessionId: 'ses_child',
        cloudAgentSessionId: null,
        cloudAgentSessionScopeId: 'workspace_11111111-1111-4111-8111-111111111111',
        lineage: {
          kind: 'descendant',
          parentSessionId: 'ses_parent',
          rootCloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        },
      },
    });
    expect(
      classifySessionSyncIdentityResponse({
        response: { outcome: 'live', summary, lineage: { kind: 'hosted' } },
        expected: { creatorUserId: 'user-1', sessionId: 'ses_other' },
      })
    ).toEqual({ kind: 'conflict', reason: 'identifier_pair_mismatch' });
    expect(
      classifySessionSyncIdentityResponse({
        response: {
          outcome: 'live',
          summary: { ...summary, tenant: orgTenant },
          lineage: { kind: 'hosted' },
        },
        expected: { creatorUserId: 'user-1', tenant },
      })
    ).toEqual({ kind: 'wrong_tenant' });
    expect(
      classifySessionSyncIdentityResponse({
        response: { outcome: 'tenant_mismatch' },
        expected: { creatorUserId: 'user-1', tenant: orgTenant },
      })
    ).toEqual({ kind: 'wrong_tenant' });
    expect(
      classifySessionSyncIdentityResponse({
        response: { outcome: 'revoked' },
        expected: { creatorUserId: 'user-1' },
      })
    ).toEqual({ kind: 'revoked' });
    expect(
      classifySessionSyncIdentityResponse({
        response: { outcome: 'conflict' },
        expected: { creatorUserId: 'user-1' },
      })
    ).toEqual({ kind: 'conflict', reason: 'identifier_pair_mismatch' });
    expect(
      classifySessionSyncIdentityResponse({
        response: {
          outcome: 'deleted',
          sessionID: 'ses_hosted',
          tenant,
          deletedAt: 4,
        },
        expected: { creatorUserId: 'user-1', sessionId: 'ses_hosted' },
      })
    ).toEqual({ kind: 'deleted', source: 'session_sync' });
    expect(
      classifySessionSyncIdentityResponse({
        response: { outcome: 'absent' },
        expected: { creatorUserId: 'user-1' },
      })
    ).toEqual({ kind: 'unknown' });
  });
});
