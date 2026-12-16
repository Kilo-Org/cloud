import { describe, expect, it } from 'vitest';
import {
  classifyRetainedDiskBackfillEvidence,
  countRetainedDiskBackfillResults,
  RETAINED_DISK_BACKFILL_MAX_CANDIDATES,
  retainedDiskBackfillCandidateSchema,
  retainedDiskBackfillPolicy,
  retainedDiskBackfillRequestSchema,
  sessionMatchesSandbox,
  type RetainedDiskBackfillEvidenceRows,
  type RetainedDiskBackfillPolicyInput,
} from './retained-disk-backfill.js';

const CANDIDATE = retainedDiskBackfillCandidateSchema.parse({
  sandboxId: `sbx-${'a'.repeat(48)}`,
  sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
  generation: '22222222-2222-4222-8222-222222222222',
  allocationId: '33333333-3333-4333-8333-333333333333',
});
const INSTALLATION = '44444444-4444-4444-8444-444444444444';
const KILO_SESSION = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';

function rows(
  overrides: Partial<RetainedDiskBackfillEvidenceRows> = {}
): RetainedDiskBackfillEvidenceRows {
  return {
    sessionRows: [
      {
        sessionId: KILO_SESSION,
        userId: 'user-1',
        orgId: null,
        createdOnPlatform: 'code-review',
        cloudAgentSessionId: CANDIDATE.sessionId,
        worktreeId: null,
        parentSessionId: null,
      },
    ],
    sandboxSessions: [
      {
        cloudAgentSessionId: CANDIDATE.sessionId,
        kiloSessionId: KILO_SESSION,
      },
    ],
    attempts: [
      {
        attemptId: 'attempt-1',
        attemptStatus: 'completed',
        attemptSessionId: CANDIDATE.sessionId,
        attemptCliSessionId: KILO_SESSION,
        reviewId: 'review-1',
        reviewStatus: 'completed',
        reviewSessionId: CANDIDATE.sessionId,
        reviewCliSessionId: KILO_SESSION,
      },
    ],
    reviews: [
      {
        id: 'review-1',
        status: 'completed',
        sessionId: CANDIDATE.sessionId,
        cliSessionId: KILO_SESSION,
      },
    ],
    ...overrides,
  };
}

function input(
  overrides: Partial<RetainedDiskBackfillPolicyInput> = {}
): RetainedDiskBackfillPolicyInput {
  return {
    candidate: CANDIDATE,
    managedRelease: 'none',
    deletionPending: false,
    existingBlocker: undefined,
    providerKind: 'aws-ec2',
    hasRetainedCapability: true,
    interactive: false,
    routes: [
      {
        sessionId: CANDIDATE.sessionId,
        createdOnPlatform: 'code-review',
        userId: 'user-1',
        orgId: null,
      },
    ],
    workspaceOwner: null,
    storedOwner: 'user-1',
    byoc: { userId: 'user-1' },
    sessionBound: true,
    evidence: {
      kind: 'eligible',
      session: { userId: 'user-1', orgId: null, kiloSessionId: KILO_SESSION },
    },
    target: {
      generation: CANDIDATE.generation,
      allocationId: CANDIDATE.allocationId,
      createdForAllocation: CANDIDATE.allocationId,
      retained: true,
      installation: INSTALLATION,
    },
    targetError: false,
    installationCheck: 'verified',
    ...overrides,
  };
}

describe('retained disk backfill request bounds', () => {
  it('accepts one bounded explicit candidate batch', () => {
    expect(retainedDiskBackfillRequestSchema.safeParse({ candidates: [CANDIDATE] }).success).toBe(
      true
    );
  });

  it('accepts an optional expected installation on the candidate', () => {
    expect(
      retainedDiskBackfillRequestSchema.safeParse({
        candidates: [{ ...CANDIDATE, installation: INSTALLATION }],
      }).success
    ).toBe(true);
    expect(
      retainedDiskBackfillRequestSchema.safeParse({
        candidates: [{ ...CANDIDATE, installation: 'bad' }],
      }).success
    ).toBe(false);
  });

  it('rejects empty, oversized, duplicate and malformed candidates', () => {
    for (const value of [
      { candidates: [] },
      { candidates: [CANDIDATE, CANDIDATE] },
      { candidates: [CANDIDATE, { ...CANDIDATE, sandboxId: `sbx-${'b'.repeat(48)}` }] },
      { candidates: [{ ...CANDIDATE, extra: 'x' }] },
      { candidates: [{ ...CANDIDATE, sandboxId: 'sbx-short' }] },
      { candidates: [{ ...CANDIDATE, sessionId: 'ses_short' }] },
      { candidates: [{ ...CANDIDATE, generation: 'not-a-uuid' }] },
      { candidates: [{ ...CANDIDATE, allocationId: 'not-a-uuid' }] },
      { candidates: [CANDIDATE], extra: true },
      {
        candidates: Array.from(
          { length: RETAINED_DISK_BACKFILL_MAX_CANDIDATES + 1 },
          (_, index) => ({
            ...CANDIDATE,
            sandboxId: `sbx-${index.toString(16).padStart(48, '0')}`,
            sessionId: `workspace_${index.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`,
          })
        ),
      },
    ]) {
      expect(retainedDiskBackfillRequestSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe('session-to-sandbox deterministic binding', () => {
  it('accepts the legacy allocation, legacy code-review and current placed keys', async () => {
    const sessionId = CANDIDATE.sessionId;
    for (const prefix of ['ses', 'crv']) {
      const { hashToSandboxId } = await import('../../sandbox-id.js');
      const sandboxId = await hashToSandboxId(sessionId, prefix);
      await expect(sessionMatchesSandbox(sessionId, sandboxId)).resolves.toBe(true);
    }
    const { hashToSandboxId } = await import('../../sandbox-id.js');
    const placed = await hashToSandboxId(`control-isolated-v1:${sessionId}`, 'sbx');
    await expect(sessionMatchesSandbox(sessionId, placed)).resolves.toBe(true);
    await expect(sessionMatchesSandbox(sessionId, `sbx-${'f'.repeat(48)}`)).resolves.toBe(false);
  });
});

describe('positive terminal code-review evidence', () => {
  it('accepts a code-review session whose every attempt and review is terminal', () => {
    expect(classifyRetainedDiskBackfillEvidence(CANDIDATE, rows())).toEqual({
      kind: 'eligible',
      session: { userId: 'user-1', orgId: null, kiloSessionId: KILO_SESSION },
    });
  });

  it.each(['completed', 'failed', 'cancelled', 'interrupted'])(
    'treats %s as terminal evidence',
    status => {
      expect(
        classifyRetainedDiskBackfillEvidence(
          CANDIDATE,
          rows({
            attempts: rows().attempts.map(attempt => ({
              ...attempt,
              attemptStatus: status,
              reviewStatus: status,
            })),
            reviews: rows().reviews.map(review => ({ ...review, status })),
          })
        )
      ).toMatchObject({ kind: 'eligible' });
    }
  );

  it('rejects missing, unknown and interactive session evidence', () => {
    expect(classifyRetainedDiskBackfillEvidence(CANDIDATE, rows({ sessionRows: [] }))).toEqual({
      kind: 'blocked',
      blocker: 'review_evidence_unknown',
    });
    expect(
      classifyRetainedDiskBackfillEvidence(
        CANDIDATE,
        rows({
          sessionRows: rows().sessionRows.map(row => ({
            ...row,
            createdOnPlatform: 'cloud-agent-web',
          })),
        })
      )
    ).toEqual({ kind: 'blocked', blocker: 'interactive_workspace' });
    expect(
      classifyRetainedDiskBackfillEvidence(
        CANDIDATE,
        rows({
          sessionRows: rows().sessionRows.map(row => ({
            ...row,
            createdOnPlatform: 'cloud-agent',
          })),
        })
      )
    ).toEqual({ kind: 'blocked', blocker: 'review_evidence_unknown' });
    expect(
      classifyRetainedDiskBackfillEvidence(
        CANDIDATE,
        rows({
          sessionRows: rows().sessionRows.map(row => ({
            ...row,
            createdOnPlatform: 'unknown',
          })),
        })
      )
    ).toEqual({ kind: 'blocked', blocker: 'review_evidence_unknown' });
  });

  it('rejects a workspace or sandbox with another session or unknown review ownership', () => {
    expect(
      classifyRetainedDiskBackfillEvidence(
        CANDIDATE,
        rows({ sessionRows: rows().sessionRows.map(row => ({ ...row, worktreeId: 'worktree_1' })) })
      )
    ).toEqual({ kind: 'blocked', blocker: 'review_evidence_unknown' });
    expect(
      classifyRetainedDiskBackfillEvidence(
        CANDIDATE,
        rows({
          sessionRows: rows().sessionRows.map(row => ({ ...row, parentSessionId: 'ses_parent' })),
        })
      )
    ).toEqual({ kind: 'blocked', blocker: 'review_evidence_unknown' });
    expect(
      classifyRetainedDiskBackfillEvidence(
        CANDIDATE,
        rows({
          sandboxSessions: [
            { cloudAgentSessionId: 'workspace_other', kiloSessionId: KILO_SESSION },
          ],
        })
      )
    ).toEqual({ kind: 'blocked', blocker: 'review_evidence_unknown' });
    expect(
      classifyRetainedDiskBackfillEvidence(
        CANDIDATE,
        rows({
          sandboxSessions: [
            { cloudAgentSessionId: CANDIDATE.sessionId, kiloSessionId: 'ses_other' },
          ],
        })
      )
    ).toEqual({ kind: 'blocked', blocker: 'review_evidence_unknown' });
    expect(classifyRetainedDiskBackfillEvidence(CANDIDATE, rows({ attempts: [] }))).toEqual({
      kind: 'blocked',
      blocker: 'review_evidence_unknown',
    });
    expect(
      classifyRetainedDiskBackfillEvidence(
        CANDIDATE,
        rows({
          attempts: rows().attempts.map(attempt => ({
            ...attempt,
            attemptSessionId: 'workspace_other',
          })),
        })
      )
    ).toEqual({ kind: 'blocked', blocker: 'review_evidence_unknown' });
    expect(
      classifyRetainedDiskBackfillEvidence(
        CANDIDATE,
        rows({
          attempts: rows().attempts.map(attempt => ({ ...attempt, attemptSessionId: null })),
          reviews: [],
        })
      )
    ).toMatchObject({ kind: 'eligible' });
  });

  it('rejects any non-terminal attempt or review', () => {
    for (const status of ['pending', 'queued', 'running']) {
      expect(
        classifyRetainedDiskBackfillEvidence(
          CANDIDATE,
          rows({
            attempts: rows().attempts.map(attempt => ({
              ...attempt,
              attemptStatus: status,
            })),
          })
        )
      ).toEqual({ kind: 'blocked', blocker: 'review_not_terminal' });
      expect(
        classifyRetainedDiskBackfillEvidence(
          CANDIDATE,
          rows({ reviews: rows().reviews.map(review => ({ ...review, status })) })
        )
      ).toEqual({ kind: 'blocked', blocker: 'review_not_terminal' });
    }
  });
});

describe('retained disk backfill policy', () => {
  it('reports the exact matching retained disk when every fence passes', () => {
    expect(retainedDiskBackfillPolicy(input())).toEqual({
      disk: {
        generation: CANDIDATE.generation,
        allocationId: CANDIDATE.allocationId,
        installation: INSTALLATION,
        retained: true,
        generationMatches: true,
        allocationMatches: true,
        createdForAllocationMatches: true,
        installationCheck: 'verified',
      },
    });
  });

  it.each([
    ['deletionPending', { deletionPending: true }, 'deletion_pending'],
    ['managed in progress', { managedRelease: 'in_progress' }, 'release_in_progress'],
    ['managed scheduled', { managedRelease: 'scheduled' }, 'release_scheduled'],
    ['release blocker', { existingBlocker: 'sandbox_v1_workspace' }, 'sandbox_v1_workspace'],
    ['provider', { providerKind: 'vercel' }, 'provider_not_aws_byoc'],
    ['capability', { hasRetainedCapability: false }, 'provider_not_aws_byoc'],
    ['session binding', { sessionBound: false }, 'session_mismatch'],
    ['interactive mark', { interactive: true }, 'interactive_workspace'],
    [
      'interactive route',
      { routes: [{ sessionId: CANDIDATE.sessionId, createdOnPlatform: 'cloud-agent-web' }] },
      'interactive_workspace',
    ],
    [
      'other route session',
      { routes: [{ sessionId: 'workspace_other', createdOnPlatform: 'code-review' }] },
      'session_mismatch',
    ],
    ['unavailable evidence', { evidence: { kind: 'unavailable' } }, 'evidence_unavailable'],
    [
      'not terminal evidence',
      { evidence: { kind: 'blocked', blocker: 'review_not_terminal' } },
      'review_not_terminal',
    ],
    ['missing stored owner', { storedOwner: null }, 'owner_mismatch'],
    ['stored owner mismatch', { storedOwner: 'user-2' }, 'owner_mismatch'],
    ['byoc org mismatch', { byoc: { organizationId: 'org-1' } }, 'owner_mismatch'],
    [
      'workspace owner mismatch',
      { workspaceOwner: { userId: 'user-2', orgId: null } },
      'owner_mismatch',
    ],
    [
      'route owner mismatch',
      {
        routes: [
          {
            sessionId: CANDIDATE.sessionId,
            createdOnPlatform: 'code-review',
            userId: 'user-2',
            orgId: null,
          },
        ],
      },
      'owner_mismatch',
    ],
    ['provider read error', { targetError: true }, 'provider_unavailable'],
    ['missing target', { target: undefined, installationCheck: 'not_checked' }, 'disk_missing'],
    [
      'generation drift',
      {
        target: {
          generation: '55555555-5555-4555-8555-555555555555',
          allocationId: CANDIDATE.allocationId,
          createdForAllocation: CANDIDATE.allocationId,
          retained: true,
          installation: INSTALLATION,
        },
      },
      'generation_mismatch',
    ],
    [
      'resumed allocation',
      {
        target: {
          generation: CANDIDATE.generation,
          allocationId: '55555555-5555-4555-8555-555555555555',
          createdForAllocation: CANDIDATE.allocationId,
          retained: true,
          installation: INSTALLATION,
        },
      },
      'resumed_workspace',
    ],
    [
      'resumed generation named by its latest allocation',
      {
        target: {
          generation: CANDIDATE.generation,
          allocationId: CANDIDATE.allocationId,
          createdForAllocation: '55555555-5555-4555-8555-555555555555',
          retained: true,
          installation: INSTALLATION,
        },
      },
      'resumed_workspace',
    ],
    [
      'not retained',
      {
        target: {
          generation: CANDIDATE.generation,
          allocationId: CANDIDATE.allocationId,
          createdForAllocation: CANDIDATE.allocationId,
          retained: false,
          installation: INSTALLATION,
        },
      },
      'disk_not_retained',
    ],
    [
      'missing installation',
      {
        target: {
          generation: CANDIDATE.generation,
          allocationId: CANDIDATE.allocationId,
          createdForAllocation: CANDIDATE.allocationId,
          retained: true,
        },
      },
      'aws_installation_mismatch',
    ],
    ['installation mismatch', { installationCheck: 'mismatch' }, 'aws_installation_mismatch'],
    [
      'candidate installation mismatch',
      { candidate: { ...CANDIDATE, installation: '55555555-5555-4555-8555-555555555555' } },
      'aws_installation_mismatch',
    ],
    [
      'installation unavailable',
      { installationCheck: 'unavailable' },
      'aws_installation_unavailable',
    ],
    [
      'installation not checked',
      { installationCheck: 'not_checked' },
      'aws_installation_unavailable',
    ],
  ] as const)('skips on %s', (_name, overrides, blocker) => {
    const decision = retainedDiskBackfillPolicy(
      input(overrides as Partial<RetainedDiskBackfillPolicyInput>)
    );
    expect(decision.blocker).toBe(blocker);
  });

  it('accepts an organization-owned BYOC session only for its organization', () => {
    const orgInput = input({
      byoc: { organizationId: 'org-1' },
      evidence: {
        kind: 'eligible',
        session: { userId: 'user-1', orgId: 'org-1', kiloSessionId: KILO_SESSION },
      },
      routes: [
        {
          sessionId: CANDIDATE.sessionId,
          createdOnPlatform: 'code-review',
          userId: 'user-1',
          orgId: 'org-1',
        },
      ],
    });
    expect(retainedDiskBackfillPolicy(orgInput).blocker).toBeUndefined();
    expect(
      retainedDiskBackfillPolicy({
        ...orgInput,
        byoc: { userId: 'user-1' },
      }).blocker
    ).toBe('owner_mismatch');
  });
});

describe('retained disk backfill counts', () => {
  it('counts each decision class once', () => {
    expect(
      countRetainedDiskBackfillResults([
        { index: 0, decision: 'eligible' },
        { index: 1, decision: 'skipped', blocker: 'interactive_workspace' },
        { index: 2, decision: 'destroyed' },
        { index: 3, decision: 'accepted' },
        { index: 4, decision: 'refused' },
        { index: 5, decision: 'retryable' },
      ])
    ).toEqual({
      total: 6,
      eligible: 1,
      skipped: 1,
      destroyed: 1,
      accepted: 1,
      refused: 1,
      retryable: 1,
    });
  });
});
