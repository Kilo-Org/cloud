import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { security_remediation_attempts, security_remediations } from '@kilocode/db/schema';
import type * as remediationDbModule from './security-remediation';

const mockSelect: jest.Mock = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: (...args: unknown[]) => mockSelect(...args),
  },
}));

let getLatestRemediationSummaries: typeof remediationDbModule.getLatestRemediationSummaries;
let getRemediationAttemptHistory: typeof remediationDbModule.getRemediationAttemptHistory;

function createSelectChain(rows: unknown[]) {
  const chain = {
    from: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve(rows).then(onFulfilled, onRejected),
  };
  return chain;
}

function makeAttemptRow() {
  return {
    id: 'attempt-1',
    status: 'pr_opened',
    origin: 'manual',
    attempt_number: 1,
    requested_by_user_id: 'user-1',
    remediation_model_slug: 'model-1',
    branch_name: 'fix/security',
    pr_url: 'https://github.com/kilo/repo/pull/1',
    pr_number: 1,
    pr_draft: false,
    pr_head_branch: 'fix/security',
    pr_base_branch: 'main',
    failure_code: null,
    blocked_reason: null,
    last_error_redacted: null,
    validation_evidence: [{ command: 'test', passed: true }],
    risk_notes: null,
    draft_reason: null,
    cancellation_requested_at: '2026-01-01 00:00:30+00',
    queued_at: '2026-01-01 00:00:00+00',
    launched_at: '2026-01-01 00:01:00+00',
    completed_at: '2026-01-01 00:02:00+00',
    created_at: '2026-01-01 00:00:00+00',
    updated_at: '2026-01-01 00:02:00+00',
  };
}

function makeRemediationRow() {
  return {
    id: 'remediation-1',
    status: 'pr_opened',
    latest_attempt_id: 'attempt-1',
    pr_url: 'https://github.com/kilo/repo/pull/1',
    pr_number: 1,
    pr_draft: false,
    pr_head_branch: 'fix/security',
    pr_base_branch: 'main',
    failure_code: null,
    blocked_reason: null,
    outcome_summary: 'PR opened',
    completed_at: '2026-01-01 00:01:30+00',
    updated_at: '2026-01-01 00:02:00+00',
  };
}

beforeAll(async () => {
  ({ getLatestRemediationSummaries, getRemediationAttemptHistory } =
    await import('./security-remediation'));
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('getLatestRemediationSummaries', () => {
  it('selects only the columns consumed by the summary and serializes them', async () => {
    mockSelect.mockReturnValue(
      createSelectChain([
        {
          findingId: 'finding-1',
          remediation: makeRemediationRow(),
          attempt: makeAttemptRow(),
        },
      ])
    );

    const summaries = await getLatestRemediationSummaries(['finding-1']);

    const selection = mockSelect.mock.calls[0]?.[0] as {
      findingId: unknown;
      remediation: Record<string, unknown>;
      attempt: Record<string, unknown>;
    };
    expect(selection.remediation).not.toBe(security_remediations);
    expect(selection.attempt).not.toBe(security_remediation_attempts);
    expect(Object.keys(selection.remediation).sort()).toEqual([
      'blocked_reason',
      'completed_at',
      'failure_code',
      'id',
      'latest_attempt_id',
      'outcome_summary',
      'pr_base_branch',
      'pr_draft',
      'pr_head_branch',
      'pr_number',
      'pr_url',
      'status',
      'updated_at',
    ]);
    expect(selection.attempt).not.toHaveProperty('structured_result');
    expect(selection.attempt).not.toHaveProperty('final_assistant_message');
    expect(Object.keys(selection.attempt).sort()).toEqual([
      'attempt_number',
      'blocked_reason',
      'branch_name',
      'cancellation_requested_at',
      'completed_at',
      'created_at',
      'draft_reason',
      'failure_code',
      'id',
      'last_error_redacted',
      'launched_at',
      'origin',
      'pr_base_branch',
      'pr_draft',
      'pr_head_branch',
      'pr_number',
      'pr_url',
      'queued_at',
      'remediation_model_slug',
      'requested_by_user_id',
      'risk_notes',
      'status',
      'updated_at',
      'validation_evidence',
    ]);

    expect(summaries.get('finding-1')).toEqual({
      id: 'remediation-1',
      status: 'pr_opened',
      latestAttemptId: 'attempt-1',
      prUrl: 'https://github.com/kilo/repo/pull/1',
      prNumber: 1,
      prDraft: false,
      prHeadBranch: 'fix/security',
      prBaseBranch: 'main',
      failureCode: null,
      blockedReason: null,
      outcomeSummary: 'PR opened',
      completedAt: '2026-01-01T00:01:30.000Z',
      updatedAt: '2026-01-01T00:02:00.000Z',
      latestAttempt: {
        id: 'attempt-1',
        status: 'pr_opened',
        origin: 'manual',
        attemptNumber: 1,
        requestedByUserId: 'user-1',
        remediationModelSlug: 'model-1',
        branchName: 'fix/security',
        prUrl: 'https://github.com/kilo/repo/pull/1',
        prNumber: 1,
        prDraft: false,
        prHeadBranch: 'fix/security',
        prBaseBranch: 'main',
        failureCode: null,
        blockedReason: null,
        lastErrorRedacted: null,
        validationEvidence: [{ command: 'test', passed: true }],
        riskNotes: null,
        draftReason: null,
        cancellationRequestedAt: '2026-01-01T00:00:30.000Z',
        queuedAt: '2026-01-01T00:00:00.000Z',
        launchedAt: '2026-01-01T00:01:00.000Z',
        completedAt: '2026-01-01T00:02:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:02:00.000Z',
      },
    });
  });

  it('keeps null latestAttempt and null completedAt when absent', async () => {
    mockSelect.mockReturnValue(
      createSelectChain([
        {
          findingId: 'finding-1',
          remediation: { ...makeRemediationRow(), latest_attempt_id: null, completed_at: null },
          attempt: null,
        },
      ])
    );

    const summaries = await getLatestRemediationSummaries(['finding-1']);

    expect(summaries.get('finding-1')?.latestAttemptId).toBeNull();
    expect(summaries.get('finding-1')?.completedAt).toBeNull();
    expect(summaries.get('finding-1')?.latestAttempt).toBeNull();
  });
});

describe('getRemediationAttemptHistory', () => {
  it('selects only the columns consumed by serialization', async () => {
    mockSelect.mockReturnValue(createSelectChain([makeAttemptRow()]));

    const attempts = await getRemediationAttemptHistory('finding-1');

    const selection = mockSelect.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(selection).not.toBe(security_remediation_attempts);
    expect(selection).not.toHaveProperty('structured_result');
    expect(selection).not.toHaveProperty('final_assistant_message');
    expect(Object.keys(selection).sort()).toEqual([
      'attempt_number',
      'blocked_reason',
      'branch_name',
      'cancellation_requested_at',
      'completed_at',
      'created_at',
      'draft_reason',
      'failure_code',
      'id',
      'last_error_redacted',
      'launched_at',
      'origin',
      'pr_base_branch',
      'pr_draft',
      'pr_head_branch',
      'pr_number',
      'pr_url',
      'queued_at',
      'remediation_model_slug',
      'requested_by_user_id',
      'risk_notes',
      'status',
      'updated_at',
      'validation_evidence',
    ]);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      id: 'attempt-1',
      attemptNumber: 1,
      cancellationRequestedAt: '2026-01-01T00:00:30.000Z',
      queuedAt: '2026-01-01T00:00:00.000Z',
      launchedAt: '2026-01-01T00:01:00.000Z',
      completedAt: '2026-01-01T00:02:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:02:00.000Z',
    });
  });
});

describe('SecurityFindingListRow projection type contract', () => {
  it('narrows listSecurityFindings raw_data to updated_at through remediation decoration', () => {
    const webRoot = path.resolve(__dirname, '../../../..');
    const tsgoBin = path.join(webRoot, 'node_modules/.bin/tsgo');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-finding-list-row-'));

    try {
      const probePath = path.join(tmpDir, 'probe.ts');
      const tsconfigPath = path.join(tmpDir, 'tsconfig.json');

      fs.writeFileSync(
        probePath,
        `
import {
  listSecurityFindings,
  type SecurityFindingListRow,
} from '@/lib/security-agent/db/security-findings';
import { decorateFindingsWithRemediation } from '@/lib/security-agent/db/security-remediation';
import type { SecurityAgentConfig } from '@/lib/security-agent/core/types';

export async function validListUsage(config: SecurityAgentConfig) {
  const { findings } = await listSecurityFindings({ owner: { userId: 'user-1' } });
  const row: SecurityFindingListRow | undefined = findings[0];
  const updatedAt: string | undefined = row?.raw_data?.updated_at;
  const decorated = await decorateFindingsWithRemediation({
    findings,
    config,
    isAgentEnabled: true,
    repoFullNamesInScope: [],
  });
  const decoratedUpdatedAt: string | undefined = decorated[0]?.raw_data?.updated_at;
  return { updatedAt, decoratedUpdatedAt };
}

export async function invalidUnprojectedRawDataUsage(config: SecurityAgentConfig) {
  const { findings } = await listSecurityFindings({ owner: { userId: 'user-1' } });
  const unprojectedListField = findings[0]?.raw_data?.number;
  const decorated = await decorateFindingsWithRemediation({
    findings,
    config,
    isAgentEnabled: true,
    repoFullNamesInScope: [],
  });
  const unprojectedDecoratedField = decorated[0]?.raw_data?.security_advisory;
  return { unprojectedListField, unprojectedDecoratedField };
}
`
      );

      fs.writeFileSync(
        tsconfigPath,
        JSON.stringify({
          extends: path.join(webRoot, 'tsconfig.json'),
          compilerOptions: {
            noEmit: true,
            incremental: false,
          },
          files: [
            probePath,
            path.join(__dirname, 'security-findings.ts'),
            path.join(__dirname, 'security-remediation.ts'),
            path.resolve(__dirname, '../router/shared-handlers.ts'),
          ],
          include: [path.resolve(webRoot, '../../packages/web-shared/src/types/*.d.ts')],
        })
      );

      const result = spawnSync(
        tsgoBin,
        ['-p', tsconfigPath, '--pretty', 'false', '--checkers', '1'],
        {
          cwd: webRoot,
          encoding: 'utf8',
          env: { ...process.env, GOMEMLIMIT: '2GiB' },
        }
      );

      expect(result.error).toBeUndefined();
      const diagnostics = `${result.stdout}\n${result.stderr}`
        .split('\n')
        .map(line => line.trim())
        .filter(line => /error TS\d+:/.test(line));

      expect(diagnostics).toHaveLength(2);
      expect(diagnostics).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /probe\.ts\(\d+,\d+\): error TS2339:.*Property 'number' does not exist/
          ),
          expect.stringMatching(
            /probe\.ts\(\d+,\d+\): error TS2339:.*Property 'security_advisory' does not exist/
          ),
        ])
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});
