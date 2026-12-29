/* eslint-disable max-lines -- the build vocabulary suite keeps stage, failure, snapshot, warning, and price copy assertions together. */
import { describe, expect, it } from 'vitest';
import {
  classifyEnvironmentBuildAction,
  classifyEnvironmentBuildFailure,
  classifyEnvironmentBuildStage,
  ENVIRONMENT_BUILD_FAILURE_CODES,
  ENVIRONMENT_BUILD_PUBLIC_STATES,
  ENVIRONMENT_BUILD_STAGE_CODES,
  type EnvironmentBuildFailureCode,
  type EnvironmentBuildStageCode,
  isEnvironmentBuildActive,
} from '@kilocode/cloud-agent-sdk/environment-build-status';
import { type TFunction } from 'i18next';

import { type SessionComputeRate } from '@/lib/session-compute-total';

import {
  buildBackoffWarning,
  buildComputePriceNote,
  buildFailureText,
  buildSetupBudgetWarning,
  buildStageLabel,
  buildSummaryLabel,
  environmentBuildAction,
  type EnvironmentBuildStatusRow,
  type EnvironmentBuildSummaryRow,
  isBuildActive,
  publishedSnapshotSources,
} from './environment-build-copy';

/** The catalog itself is covered by the i18n check; these tests read the key. */
const t = ((key: string) => key) as TFunction;

const published = {
  buildId: '33333333-3333-4333-8333-333333333333',
  revision: 1,
  sourceCommit: null,
  sourceBranch: null,
  capturedAt: 1,
  size: null,
  setupDurationMs: 1,
  stale: null,
  expiresAt: 2,
};

function build(overrides: Partial<EnvironmentBuildSummaryRow> = {}): EnvironmentBuildSummaryRow {
  return {
    buildId: '11111111-1111-4111-8111-111111111111',
    revision: 1,
    trigger: 'manual',
    state: 'preparing',
    outcome: null,
    step: null,
    failureReason: null,
    failureDetail: null,
    sourceCommit: null,
    sourceBranch: null,
    setupDurationMs: null,
    createdAt: 1,
    finishedAt: null,
    cleanup: 'not_started',
    logTruncated: false,
    ...overrides,
  };
}

function status(overrides: Partial<EnvironmentBuildStatusRow> = {}): EnvironmentBuildStatusRow {
  return {
    environmentId: '22222222-2222-4222-8222-222222222222',
    supported: true,
    unsupportedReason: null,
    configurationRevision: 3,
    activeBuild: null,
    latestBuild: null,
    published: null,
    automaticBackoff: null,
    sessionPreparationBudgetMs: 600_000,
    ...overrides,
  };
}

describe('isBuildActive', () => {
  it('treats every non-terminal state as running', () => {
    for (const state of ENVIRONMENT_BUILD_PUBLIC_STATES) {
      expect(isBuildActive(build({ state }))).toBe(isEnvironmentBuildActive(state));
    }
    expect(isBuildActive(build({ state: 'queued' }))).toBe(true);
    expect(isBuildActive(build({ state: 'stopping' }))).toBe(true);
    expect(isBuildActive(build({ state: 'succeeded' }))).toBe(false);
    expect(isBuildActive(build({ state: 'failed' }))).toBe(false);
    expect(isBuildActive(build({ state: 'canceled' }))).toBe(false);
    expect(isBuildActive(build({ state: 'obsolete' }))).toBe(false);
    expect(isBuildActive(null)).toBe(false);
    expect(isBuildActive(undefined)).toBe(false);
  });
});

describe('buildStageLabel', () => {
  it('maps every canonical stage code to localized copy', () => {
    const cases: Record<
      EnvironmentBuildStageCode,
      { build: Partial<EnvironmentBuildSummaryRow>; key: string }
    > = {
      queued: { build: { state: 'queued' }, key: 'common.queued' },
      preparing_clone: { build: { step: 'clone' }, key: 'agentChat.environment.buildCloning' },
      preparing_setup: { build: { step: 'setup' }, key: 'agentChat.environment.buildSetup' },
      preparing_cleanup: { build: { step: 'cleanup' }, key: 'agentChat.environment.buildCleanup' },
      preparing_other: { build: { step: 'archive' }, key: 'agentChat.environment.buildPreparing' },
      capturing: { build: { state: 'capturing' }, key: 'agentChat.environment.buildCapturing' },
      publishing: { build: { state: 'publishing' }, key: 'agentChat.environment.buildPublishing' },
      stopping_succeeded: {
        build: { state: 'stopping', outcome: 'succeeded' },
        key: 'agentChat.environment.buildFinishing',
      },
      stopping_canceled: {
        build: { state: 'stopping', outcome: 'canceled' },
        key: 'common.cancelled',
      },
      stopping_cleanup_failing: {
        build: { state: 'stopping', cleanup: 'failing' },
        key: 'agentChat.environment.buildStoppingRetrying',
      },
      stopping: { build: { state: 'stopping' }, key: 'agentChat.environment.buildStopping' },
      succeeded: { build: { state: 'succeeded' }, key: 'agentChat.environment.buildSucceeded' },
      failed: { build: { state: 'failed' }, key: 'common.failed' },
      canceled: { build: { state: 'canceled' }, key: 'common.cancelled' },
      obsolete: { build: { state: 'obsolete' }, key: 'agentChat.environment.buildSuperseded' },
    };
    expect(Object.keys(cases).sort()).toEqual([...ENVIRONMENT_BUILD_STAGE_CODES].sort());
    for (const code of ENVIRONMENT_BUILD_STAGE_CODES) {
      const row = build(cases[code].build);
      expect(classifyEnvironmentBuildStage(row)).toBe(code);
      expect(buildStageLabel(row, t)).toBe(cases[code].key);
    }
  });
});

describe('buildFailureText', () => {
  it('maps every canonical failure code to localized copy', () => {
    const keys: Record<EnvironmentBuildFailureCode, string> = {
      clone_failed: 'agentChat.environment.failureClone',
      setup_failed: 'agentChat.environment.failureSetup',
      setup_timeout: 'agentChat.environment.failureTimeout',
      cleanup_failed: 'agentChat.environment.failureCleanup',
      capture_failed: 'agentChat.environment.failureCapture',
      capture_uncertain: 'agentChat.environment.failureCaptureUncertain',
      deadline: 'agentChat.environment.failureDeadline',
      builder_lost: 'agentChat.environment.failureBuilderLost',
      builder_start_failed: 'agentChat.environment.failureBuilderStart',
      input_unavailable: 'agentChat.environment.failureGeneric',
      repository_unauthorized: 'agentChat.environment.failureUnauthorized',
      actor_unauthorized: 'agentChat.environment.failureActorUnauthorized',
      account_blocked: 'agentChat.environment.failureGeneric',
      billing_blocked: 'agentChat.environment.failureBilling',
      billing_unavailable: 'agentChat.environment.failureBillingUnavailable',
      container_limit_reached: 'agentChat.preparation.errorContainerLimitReached',
      configuration_changed: 'agentChat.environment.failureConfiguration',
      runtime_changed: 'agentChat.environment.failureRuntime',
      snapshots_disabled: 'agentChat.environment.buildsUnavailable',
      environment_deleted: 'agentChat.environment.failureGeneric',
      canceled: 'common.cancelled',
      not_found: 'agentChat.environment.failureGeneric',
      unsupported_provider: 'agentChat.environment.buildsUnavailable',
      unsupported: 'agentChat.environment.buildsUnavailable',
      sandbox_v1_not_enabled: 'agentChat.environment.buildsUnavailable',
      byoc_not_enrolled: 'agentChat.environment.buildsUnavailable',
      byoc_or_paid_compute_required: 'agentChat.environment.buildsUnavailable',
      provider_retired: 'agentChat.environment.buildsUnavailable',
      organization_access_revoked: 'agentChat.environment.failureActorUnauthorized',
      network_secrets_require_cloudflare: 'agentChat.environment.failureGeneric',
      network_secret_configuration_invalid: 'agentChat.environment.failureGeneric',
      runtime: 'agentChat.environment.failureRuntime',
      unknown: 'agentChat.environment.failureGeneric',
    };
    const otherReasons: Partial<Record<EnvironmentBuildFailureCode, string>> = {
      runtime: 'runtime_base_incompatible',
      unknown: 'a_reason_from_a_newer_worker',
    };
    expect(Object.keys(keys).sort()).toEqual([...ENVIRONMENT_BUILD_FAILURE_CODES].sort());
    for (const code of ENVIRONMENT_BUILD_FAILURE_CODES) {
      const reason = otherReasons[code] ?? code;
      expect(classifyEnvironmentBuildFailure(reason)).toBe(code);
      expect(buildFailureText(reason, t)).toBe(keys[code]);
    }
    expect(buildFailureText(null, t)).toBeNull();
  });
});

describe('buildSummaryLabel', () => {
  it('waits, then reads an unsupported provider before any build', () => {
    expect(buildSummaryLabel(undefined, t)).toBe('common.loading');
    expect(buildSummaryLabel(status({ supported: false }), t)).toBe(
      'agentChat.environment.buildUnavailableShort'
    );
  });

  it('prefers the running build over the last one', () => {
    expect(
      buildSummaryLabel(
        status({ activeBuild: build({ state: 'capturing' }), latestBuild: build() }),
        t
      )
    ).toBe('agentChat.environment.buildCapturing');
  });

  it('reads how the last build ended before how the snapshot stands', () => {
    expect(
      buildSummaryLabel(
        status({ latestBuild: build({ state: 'failed' }), published: published }),
        t
      )
    ).toBe('common.failed');
    expect(buildSummaryLabel(status({ published }), t)).toBe(
      'agentChat.environment.buildSucceeded'
    );
    // Only `revision` says the settings changed; `age` is a snapshot the next
    // session refreshes and `image` is one built for another sandbox image.
    expect(buildSummaryLabel(status({ published: { ...published, stale: 'revision' } }), t)).toBe(
      'agentChat.environment.buildStale'
    );
    expect(buildSummaryLabel(status({ published: { ...published, stale: 'age' } }), t)).toBe(
      'agentChat.environment.buildStaleAge'
    );
    expect(buildSummaryLabel(status({ published: { ...published, stale: 'image' } }), t)).toBe(
      'agentChat.environment.buildStaleImage'
    );
  });

  it('says so when nothing was built', () => {
    expect(buildSummaryLabel(status(), t)).toBe('agentChat.environment.buildNotBuilt');
  });
});

describe('environmentBuildAction', () => {
  it('presents every canonical action through the shared descriptor', () => {
    const active = build({ state: 'capturing' });
    const cases = [
      {
        status: status(),
        options: { canManage: false },
        expected: { kind: 'not_manager' as const },
        action: { kind: 'none', message: 'agentChat.environment.onlyManagersCanBuild' },
      },
      {
        status: undefined,
        options: { canManage: true },
        expected: { kind: 'loading' as const },
        action: { kind: 'none', message: 'common.loading' },
      },
      {
        status: status({ supported: false, unsupportedReason: 'provider' }),
        options: { canManage: true },
        expected: { kind: 'unsupported' as const, unsupportedReason: 'provider' },
        action: { kind: 'none', message: 'agentChat.environment.buildsUnavailable' },
      },
      {
        status: status({ activeBuild: build({ state: 'stopping' }) }),
        options: { canManage: true },
        expected: { kind: 'stopping' as const },
        action: { kind: 'none', message: 'agentChat.environment.waitForBuilder' },
      },
      {
        status: status({ activeBuild: active }),
        options: { canManage: true },
        expected: { kind: 'cancel' as const, buildId: active.buildId },
        action: { kind: 'cancel', buildId: active.buildId },
      },
      {
        status: status(),
        options: { canManage: true },
        expected: { kind: 'build' as const },
        action: { kind: 'build' },
      },
      {
        status: status({ published }),
        options: { canManage: true },
        expected: { kind: 'refresh' as const },
        action: { kind: 'refresh' },
      },
    ];
    for (const testCase of cases) {
      expect(classifyEnvironmentBuildAction(testCase.status, testCase.options)).toEqual(
        testCase.expected
      );
      expect(environmentBuildAction(testCase.status, testCase.options, t)).toEqual(testCase.action);
    }
  });
});

describe('publishedSnapshotSources', () => {
  it('lists every repository with its short commit', () => {
    expect(
      publishedSnapshotSources({
        ...published,
        repositories: [
          { repoFullName: 'acme/api', commit: 'abcdef1234567890abcdef1234567890abcdef12' },
          { repoFullName: 'acme/web', commit: '1234567890abcdef1234567890abcdef12345678' },
        ],
      })
    ).toEqual(['acme/api · abcdef12', 'acme/web · 12345678']);
  });

  it('falls back to the branch and commit for a single-repository snapshot', () => {
    expect(
      publishedSnapshotSources({
        ...published,
        sourceBranch: 'main',
        sourceCommit: 'abcdef1234567890abcdef1234567890abcdef12',
      })
    ).toEqual(['main · abcdef12']);
    expect(publishedSnapshotSources(published)).toEqual([]);
  });
});

describe('buildSetupBudgetWarning', () => {
  it('warns only when setup exceeds the session preparation budget', () => {
    expect(buildSetupBudgetWarning(status(), t, 'en')).toBeNull();
    expect(
      buildSetupBudgetWarning(
        status({
          published: { ...published, setupDurationMs: 60_000 },
          sessionPreparationBudgetMs: 60_000,
        }),
        t,
        'en'
      )
    ).toBeNull();
    expect(
      buildSetupBudgetWarning(
        status({
          published: { ...published, setupDurationMs: 90_000 },
          sessionPreparationBudgetMs: 60_000,
        }),
        t,
        'en'
      )
    ).toBe('agentChat.environment.buildSetupBudget');
  });

  it('falls back to the latest build duration when nothing is published', () => {
    expect(
      buildSetupBudgetWarning(
        status({
          latestBuild: build({ state: 'succeeded', setupDurationMs: 90_000 }),
          sessionPreparationBudgetMs: 60_000,
        }),
        t,
        'en'
      )
    ).toBe('agentChat.environment.buildSetupBudget');
    expect(
      buildSetupBudgetWarning(
        status({
          latestBuild: build({ state: 'succeeded', setupDurationMs: 30_000 }),
          sessionPreparationBudgetMs: 60_000,
        }),
        t,
        'en'
      )
    ).toBeNull();
  });
});

describe('buildBackoffWarning', () => {
  it('passes the failure count and formatted next attempt time to the plural message', () => {
    const calls: { key: string; options: Record<string, unknown> | undefined }[] = [];
    const captureT = ((key: string, options?: Record<string, unknown>) => {
      calls.push({ key, options });
      return key;
    }) as unknown as TFunction;
    const nextAttemptAt = Date.UTC(2026, 11, 21, 12, 30);

    expect(buildBackoffWarning({ revision: 2, failures: 1, nextAttemptAt }, captureT, 'en')).toBe(
      'agentChat.environment.buildBackoff'
    );
    expect(buildBackoffWarning({ revision: 2, failures: 3, nextAttemptAt }, captureT, 'en')).toBe(
      'agentChat.environment.buildBackoff'
    );
    expect(calls[0]?.options?.count).toBe(1);
    expect(calls[1]?.options?.count).toBe(3);
    expect(typeof calls[0]?.options?.at).toBe('string');
  });
});

describe('buildComputePriceNote', () => {
  const rates: SessionComputeRate[] = [
    {
      instance: 'standard-3',
      skuId: 'cloud-agent-containers-standard-3-2026-09',
      hourlyUsd: 1.5,
      available: true,
    },
    {
      instance: 'standard-4',
      skuId: 'cloud-agent-containers-standard-4-2026-09',
      hourlyUsd: 2.5,
      available: true,
    },
  ];
  const priceT = ((key: string, options?: Record<string, unknown>) => {
    if (key === 'cloudAgent.compute.perHour') {
      return `${String(options?.rate)}/h`;
    }
    return `${key}|${String(options?.standard)}|${String(options?.setup)}`;
  }) as unknown as TFunction;

  it('quotes standard-3 without setup commands and standard-4 with them', () => {
    expect(buildComputePriceNote(rates, priceT, 'en')).toBe(
      'agentChat.environment.buildComputePrice|$1.50/h|$2.50/h'
    );
  });

  it('omits itself when either rate is unavailable', () => {
    const standard = rates[0];
    const setup = rates[1];
    if (!standard || !setup) {
      throw new Error('The rate fixture must contain both sizes');
    }
    expect(buildComputePriceNote(undefined, priceT, 'en')).toBeNull();
    expect(buildComputePriceNote([standard], priceT, 'en')).toBeNull();
    expect(
      buildComputePriceNote([standard, { ...setup, available: false }], priceT, 'en')
    ).toBeNull();
    expect(
      buildComputePriceNote([{ ...standard, hourlyUsd: null }, setup], priceT, 'en')
    ).toBeNull();
  });
});
