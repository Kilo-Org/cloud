import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { security_remediation_attempts, security_remediations } from '@kilocode/db/schema';
import {
  computeSecurityRemediationAnalysisFingerprint,
  type SecurityRemediationFinding,
} from '@kilocode/worker-utils/security-remediation-policy';
import type { SecurityAgentConfig } from '../core/types';
import type * as remediationDbModule from './security-remediation';

const mockSelect: jest.Mock = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: (...args: unknown[]) => mockSelect(...args),
  },
}));

let getLatestRemediationSummaries: typeof remediationDbModule.getLatestRemediationSummaries;
let getRemediationAttemptHistory: typeof remediationDbModule.getRemediationAttemptHistory;
let decorateFindingsWithRemediation: typeof remediationDbModule.decorateFindingsWithRemediation;

function createSelectChain(rows: unknown[], onGroupBy?: (...args: unknown[]) => void) {
  const chain = {
    from: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    groupBy: (...args: unknown[]) => {
      onGroupBy?.(...args);
      return chain;
    },
    then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve(rows).then(onFulfilled, onRejected),
  };
  return chain;
}

function createDeferredSelectChain() {
  let resolvePromise!: (rows: unknown[]) => void;
  let rejectPromise!: (reason: unknown) => void;
  const promise = new Promise<unknown[]>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  const chain = {
    from: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    groupBy: () => chain,
    then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      promise.then(onFulfilled, onRejected),
  };
  return {
    chain,
    resolve: (rows: unknown[]) => resolvePromise(rows),
    reject: (reason: unknown) => rejectPromise(reason),
  };
}

function makeFinding(id = 'finding-1'): SecurityRemediationFinding {
  return {
    id,
    source: 'dependabot',
    source_id: `source-${id}`,
    status: 'open',
    severity: 'high',
    repo_full_name: 'kilo/repo',
    package_name: 'lodash',
    package_ecosystem: 'npm',
    dependency_scope: null,
    cve_id: null,
    ghsa_id: null,
    cwe_ids: null,
    cvss_score: null,
    title: 'Test finding',
    description: null,
    vulnerable_version_range: null,
    patched_version: null,
    manifest_path: null,
    raw_data: null,
    last_synced_at: null,
    analysis_status: 'pending',
    analysis_completed_at: null,
    analysis: null,
  };
}

function makeAnalyzableFinding(id = 'finding-1'): SecurityRemediationFinding {
  return {
    ...makeFinding(id),
    raw_data: { updated_at: '2026-01-01T00:00:00.000Z' },
    patched_version: '1.0.1',
    analysis_status: 'completed',
    analysis_completed_at: '2026-01-02T00:00:00.000Z',
    analysis: {
      sandboxAnalysis: {
        isExploitable: true,
        suggestedAction: 'open_pr',
        suggestedFix: 'Upgrade lodash',
      },
    },
  };
}

const dialect = new PgDialect();

function compileSql(fragment: SQL) {
  return dialect.sqlToQuery(fragment);
}

const config = {
  repository_selection_mode: 'all',
  auto_remediation_enabled: false,
  auto_remediation_min_severity: 'high',
  auto_remediation_include_existing: false,
  auto_remediation_require_approval: false,
  auto_remediation_enabled_at: null,
} as unknown as SecurityAgentConfig;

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
  ({
    getLatestRemediationSummaries,
    getRemediationAttemptHistory,
    decorateFindingsWithRemediation,
  } = await import('./security-remediation'));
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

describe('getRemediationBlockStates', () => {
  it('aggregates block-state flags in SQL grouped by finding and maps the result', async () => {
    const finding = makeAnalyzableFinding();
    const groupByCalls: unknown[][] = [];
    mockSelect
      .mockImplementationOnce(() => createSelectChain([]))
      .mockImplementationOnce(() =>
        createSelectChain(
          [
            {
              findingId: 'finding-1',
              hasActiveAttempt: false,
              hasPrOpened: false,
              hasAutomaticTerminalForFingerprint: false,
              hasRetryableTerminalForFinding: true,
            },
          ],
          (...args) => groupByCalls.push(args)
        )
      );

    const decorated = await decorateFindingsWithRemediation({
      findings: [finding],
      config,
      isAgentEnabled: true,
      repoFullNamesInScope: ['kilo/repo'],
    });

    const selection = mockSelect.mock.calls[1]?.[0] as Record<string, SQL>;
    expect(Object.keys(selection).sort()).toEqual([
      'findingId',
      'hasActiveAttempt',
      'hasAutomaticTerminalForFingerprint',
      'hasPrOpened',
      'hasRetryableTerminalForFinding',
    ]);
    expect(groupByCalls).toHaveLength(1);
    expect(groupByCalls[0]).toEqual([security_remediation_attempts.finding_id]);

    expect(compileSql(selection.hasActiveAttempt!).sql).toContain('coalesce(bool_or(');
    expect(compileSql(selection.hasPrOpened!).sql).toContain('coalesce(bool_or(');
    expect(compileSql(selection.hasAutomaticTerminalForFingerprint!).sql).toContain(
      'coalesce(bool_or('
    );
    expect(compileSql(selection.hasRetryableTerminalForFinding!).sql).toContain(
      'coalesce(bool_or('
    );
    expect(compileSql(selection.hasActiveAttempt!).params).toEqual([
      'queued',
      'launching',
      'running',
    ]);
    expect(compileSql(selection.hasPrOpened!).params).toEqual(['pr_opened']);
    expect(compileSql(selection.hasRetryableTerminalForFinding!).params).toEqual([
      'failed',
      'blocked',
      'no_changes_needed',
      'cancelled',
    ]);

    expect(decorated[0]?.remediationCapability).toMatchObject({
      canStart: false,
      startReason: 'eligible',
      canRetry: true,
      retryReason: 'eligible',
    });
  });

  it('matches automatic terminal attempts only against each finding fingerprint', async () => {
    const findingA = makeAnalyzableFinding('finding-a');
    const findingB = makeAnalyzableFinding('finding-b');
    const findingWithoutFingerprint = makeFinding('finding-c');
    const fingerprintA = computeSecurityRemediationAnalysisFingerprint(findingA);
    const fingerprintB = computeSecurityRemediationAnalysisFingerprint(findingB);
    expect(fingerprintA).toBeTruthy();
    expect(fingerprintB).toBeTruthy();
    expect(computeSecurityRemediationAnalysisFingerprint(findingWithoutFingerprint)).toBeNull();

    mockSelect
      .mockImplementationOnce(() => createSelectChain([]))
      .mockImplementationOnce(() => createSelectChain([]));

    await decorateFindingsWithRemediation({
      findings: [findingA, findingB, findingWithoutFingerprint],
      config,
      isAgentEnabled: false,
      repoFullNamesInScope: [],
    });

    const selection = mockSelect.mock.calls[1]?.[0] as Record<string, SQL>;
    const compiled = compileSql(selection.hasAutomaticTerminalForFingerprint!);
    expect(compiled.sql).toContain('bool_or(');
    expect(compiled.sql).toContain('"finding_id" =');
    expect(compiled.sql).toContain('"analysis_fingerprint" =');
    expect(compiled.params).toEqual([
      'finding-a',
      fingerprintA,
      'finding-b',
      fingerprintB,
      'queued',
      'launching',
      'running',
      'pr_opened',
      'blocked',
      'no_changes_needed',
    ]);
  });

  it('uses a false predicate without invalid SQL when no finding has a fingerprint', async () => {
    mockSelect
      .mockImplementationOnce(() => createSelectChain([]))
      .mockImplementationOnce(() => createSelectChain([]));

    await decorateFindingsWithRemediation({
      findings: [makeFinding('finding-a'), makeFinding('finding-b')],
      config,
      isAgentEnabled: false,
      repoFullNamesInScope: [],
    });

    const selection = mockSelect.mock.calls[1]?.[0] as Record<string, SQL>;
    const compiled = compileSql(selection.hasAutomaticTerminalForFingerprint!);
    expect(compiled.sql).toMatch(/bool_or\(false\)/);
    expect(compiled.sql).not.toContain('analysis_fingerprint');
    expect(compiled.params).toEqual([]);
  });
});

describe('decorateFindingsWithRemediation', () => {
  it('falls back to the summary status for cancel capability when no attempt row is present', async () => {
    mockSelect
      .mockImplementationOnce(() =>
        createSelectChain([
          {
            findingId: 'finding-1',
            remediation: { ...makeRemediationRow(), status: 'running' },
            attempt: null,
          },
        ])
      )
      .mockImplementationOnce(() => createSelectChain([]));

    const decorated = await decorateFindingsWithRemediation({
      findings: [makeFinding()],
      config,
      isAgentEnabled: false,
      repoFullNamesInScope: [],
    });

    expect(decorated[0]?.remediationCapability).toMatchObject({
      canCancel: true,
      cancelAttemptId: 'attempt-1',
    });
  });

  it('uses the latest attempt status over the summary status for cancel capability', async () => {
    mockSelect
      .mockImplementationOnce(() =>
        createSelectChain([
          {
            findingId: 'finding-1',
            remediation: { ...makeRemediationRow(), status: 'pr_opened' },
            attempt: { ...makeAttemptRow(), status: 'queued' },
          },
        ])
      )
      .mockImplementationOnce(() => createSelectChain([]));

    const decorated = await decorateFindingsWithRemediation({
      findings: [makeFinding()],
      config,
      isAgentEnabled: false,
      repoFullNamesInScope: [],
    });

    expect(decorated[0]?.remediationCapability).toMatchObject({
      canCancel: true,
      cancelAttemptId: 'attempt-1',
    });
  });

  it('dispatches summary and block-state queries concurrently', async () => {
    const deferreds = [createDeferredSelectChain(), createDeferredSelectChain()];
    let call = 0;
    mockSelect.mockImplementation(() => deferreds[call++]!.chain);

    const promise = decorateFindingsWithRemediation({
      findings: [makeFinding()],
      config,
      isAgentEnabled: false,
      repoFullNamesInScope: [],
    });

    expect(mockSelect).toHaveBeenCalledTimes(2);

    deferreds[1]!.resolve([]);
    deferreds[0]!.resolve([
      {
        findingId: 'finding-1',
        remediation: makeRemediationRow(),
        attempt: makeAttemptRow(),
      },
    ]);

    const decorated = await promise;
    expect(decorated).toHaveLength(1);
    expect(decorated[0]?.remediationSummary?.id).toBe('remediation-1');
  });

  it('returns [] without querying the database when no findings are provided', async () => {
    const decorated = await decorateFindingsWithRemediation({
      findings: [],
      config,
      isAgentEnabled: false,
      repoFullNamesInScope: [],
    });

    expect(decorated).toEqual([]);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it('propagates rejections from either concurrent query', async () => {
    const deferreds = [createDeferredSelectChain(), createDeferredSelectChain()];
    let call = 0;
    mockSelect.mockImplementation(() => deferreds[call++]!.chain);

    const promise = decorateFindingsWithRemediation({
      findings: [makeFinding()],
      config,
      isAgentEnabled: false,
      repoFullNamesInScope: [],
    });

    deferreds[1]!.resolve([]);
    deferreds[0]!.reject(new Error('summary query failed'));

    await expect(promise).rejects.toThrow('summary query failed');
  });
});

describe('serialized remediation PR URL validation', () => {
  it('normalizes invalid or non-pr_opened persisted PR URLs to null in summaries', async () => {
    mockSelect.mockReturnValue(
      createSelectChain([
        {
          findingId: 'finding-javascript',
          remediation: {
            ...makeRemediationRow(),
            status: 'pr_opened',
            pr_url: 'javascript:alert(1)',
          },
          attempt: null,
        },
        {
          findingId: 'finding-non-github',
          remediation: {
            ...makeRemediationRow(),
            status: 'pr_opened',
            pr_url: 'https://evil.example/kilo/repo/pull/1',
          },
          attempt: null,
        },
        {
          findingId: 'finding-blocked',
          remediation: {
            ...makeRemediationRow(),
            status: 'blocked',
            pr_url: 'https://github.com/kilo/repo/pull/1',
          },
          attempt: null,
        },
      ])
    );

    const summaries = await getLatestRemediationSummaries([
      'finding-javascript',
      'finding-non-github',
      'finding-blocked',
    ]);

    expect(summaries.get('finding-javascript')?.prUrl).toBeNull();
    expect(summaries.get('finding-javascript')?.prNumber).toBeNull();
    expect(summaries.get('finding-javascript')?.prDraft).toBeNull();
    expect(summaries.get('finding-non-github')?.prUrl).toBeNull();
    expect(summaries.get('finding-non-github')?.prNumber).toBeNull();
    expect(summaries.get('finding-non-github')?.prDraft).toBeNull();
    expect(summaries.get('finding-blocked')?.prUrl).toBeNull();
  });

  it('normalizes invalid or non-pr_opened persisted PR URLs to null in attempt history', async () => {
    mockSelect.mockReturnValue(
      createSelectChain([
        {
          ...makeAttemptRow(),
          id: 'attempt-javascript',
          status: 'pr_opened',
          pr_url: 'javascript:alert(1)',
        },
        {
          ...makeAttemptRow(),
          id: 'attempt-http',
          status: 'pr_opened',
          pr_url: 'http://github.com/kilo/repo/pull/1',
        },
        {
          ...makeAttemptRow(),
          id: 'attempt-blocked',
          status: 'blocked',
          pr_url: 'https://github.com/kilo/repo/pull/1',
        },
      ])
    );

    const attempts = await getRemediationAttemptHistory('finding-1');

    expect(attempts.map(attempt => attempt.prUrl)).toEqual([null, null, null]);
    expect(attempts.map(attempt => attempt.prNumber)).toEqual([null, null, null]);
    expect(attempts.map(attempt => attempt.prDraft)).toEqual([null, null, null]);
  });
});
