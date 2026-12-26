import {
  ENVIRONMENT_BUILD_FAILURE_CODES,
  ENVIRONMENT_BUILD_PUBLIC_STATES,
  ENVIRONMENT_BUILD_STAGE_CODES,
  classifyEnvironmentBuildAction,
  classifyEnvironmentBuildFailure,
  classifyEnvironmentBuildStage,
  isEnvironmentBuildActive,
  type EnvironmentBuildFailureCode,
  type EnvironmentBuildStageCode,
} from '@cloud-agent-shared/environment-build-status';
import {
  backoffText,
  buildAction,
  buildStageLabel,
  failureText,
  formatAge,
  isBuildActive,
  setupBudgetWarning,
  stalenessText,
  type EnvironmentBuildStatus,
  type EnvironmentBuildSummary,
} from './environment-build-display';

const NOW = 1_800_000_000_000;

function summary(overrides: Partial<EnvironmentBuildSummary> = {}): EnvironmentBuildSummary {
  return {
    buildId: '11111111-1111-4111-8111-111111111111',
    revision: 2,
    trigger: 'manual',
    state: 'preparing',
    outcome: null,
    step: null,
    failureReason: null,
    failureDetail: null,
    sourceCommit: null,
    sourceBranch: null,
    setupDurationMs: null,
    createdAt: NOW,
    finishedAt: null,
    cleanup: 'not_started',
    logTruncated: false,
    ...overrides,
  };
}

function status(overrides: Partial<EnvironmentBuildStatus> = {}): EnvironmentBuildStatus {
  return {
    environmentId: '22222222-2222-4222-8222-222222222222',
    supported: true,
    unsupportedReason: null,
    configurationRevision: 2,
    activeBuild: null,
    latestBuild: null,
    published: null,
    automaticBackoff: null,
    sessionPreparationBudgetMs: 12 * 60_000,
    ...overrides,
  };
}

const PUBLISHED = {
  buildId: '33333333-3333-4333-8333-333333333333',
  revision: 2,
  sourceCommit: 'a'.repeat(40),
  sourceBranch: 'main',
  capturedAt: NOW - 3 * 60 * 60_000,
  size: 100,
  setupDurationMs: 60_000,
  stale: null,
  expiresAt: NOW,
};

describe('environment build display', () => {
  it('classifies every state as active with the canonical predicate', () => {
    for (const state of ENVIRONMENT_BUILD_PUBLIC_STATES) {
      expect(isBuildActive(summary({ state }))).toBe(isEnvironmentBuildActive(state));
    }
    expect(isBuildActive(summary({ state: 'queued' }))).toBe(true);
    expect(isBuildActive(summary({ state: 'stopping' }))).toBe(true);
    expect(isBuildActive(summary({ state: 'succeeded' }))).toBe(false);
    expect(isBuildActive(null)).toBe(false);
    expect(isBuildActive(undefined)).toBe(false);
  });

  it('names the active stage from the coordinator state and builder step', () => {
    expect(buildStageLabel(summary({ state: 'queued' }))).toBe('Queued');
    expect(buildStageLabel(summary({ step: 'setup' }))).toBe('Running setup commands');
    expect(buildStageLabel(summary({ state: 'capturing' }))).toBe('Capturing the snapshot');
    expect(buildStageLabel(summary({ state: 'stopping', outcome: 'succeeded' }))).toBe(
      'Published; stopping the builder'
    );
    expect(
      buildStageLabel(summary({ state: 'stopping', outcome: 'failed', cleanup: 'failing' }))
    ).toBe('Stopping the builder (retrying)');
    expect(buildStageLabel(summary({ state: 'obsolete' }))).toBe('Superseded');
  });

  it('offers Build, Refresh or Cancel and requires saved configuration', () => {
    const options = { canManage: true, hasUnsavedChanges: false };
    expect(buildAction(status(), options)).toEqual({ kind: 'build', disabledReason: null });
    expect(buildAction(status({ published: PUBLISHED }), options)).toEqual({
      kind: 'refresh',
      disabledReason: null,
    });
    expect(buildAction(status(), { canManage: true, hasUnsavedChanges: true })).toEqual({
      kind: 'build',
      disabledReason: 'Save your changes before building.',
    });
    expect(buildAction(status({ activeBuild: summary() }), options)).toEqual({
      kind: 'cancel',
      buildId: summary().buildId,
    });
    expect(
      buildAction(status({ activeBuild: summary({ state: 'stopping' }) }), options)
    ).toMatchObject({
      kind: 'none',
    });
    expect(
      buildAction(status({ supported: false, unsupportedReason: 'Not enabled' }), options)
    ).toEqual({ kind: 'none', reason: 'Not enabled' });
    expect(buildAction(status(), { canManage: false, hasUnsavedChanges: false }).kind).toBe('none');
  });

  it('explains when the snapshot does not include the latest settings', () => {
    expect(
      stalenessText(status({ published: { ...PUBLISHED, revision: 1, stale: 'revision' } }))
    ).toBe('Environment settings have changed. Refresh the snapshot to include them.');
    expect(stalenessText(status({ published: PUBLISHED }))).toBeNull();
    expect(stalenessText(status({ published: { ...PUBLISHED, stale: 'image' } }))).toBe(
      'The snapshot was built for an earlier sandbox image. Sessions keep using it until a refresh publishes, unless the runtime changed.'
    );
  });

  it('warns when fresh setup exceeds the session preparation budget', () => {
    expect(setupBudgetWarning(status({ published: PUBLISHED }))).toBeNull();
    expect(
      setupBudgetWarning(status({ published: { ...PUBLISHED, setupDurationMs: 15 * 60_000 } }))
    ).toBe(
      'Fresh setup took 15m, longer than the 12m a session start allows. Sessions without the snapshot would time out.'
    );
  });

  it('names the automatic backoff without blocking a manual build', () => {
    const text = backoffText({ revision: 5, failures: 1, nextAttemptAt: NOW });
    expect(text).toMatch(
      /^Automatic builds paused after 1 failed attempt\. Next attempt: .+\. You can still build manually\.$/
    );
    expect(backoffText({ revision: 5, failures: 3, nextAttemptAt: NOW })).toContain(
      'after 3 failed attempts.'
    );
  });

  it('explains failures and formats snapshot age for the detail pane', () => {
    expect(failureText('setup_failed')).toBe('A setup command failed. See the build log.');
    expect(failureText('runtime_base_incompatible')).toBe(
      'The selected runtime release could not be installed.'
    );
    expect(formatAge(NOW - 30_000, NOW)).toBe('just now');
  });

  it('presents every canonical stage through the shared descriptor', () => {
    const cases: Record<
      EnvironmentBuildStageCode,
      { summary: Partial<EnvironmentBuildSummary>; text: string }
    > = {
      queued: { summary: { state: 'queued' }, text: 'Queued' },
      preparing_clone: { summary: { step: 'clone' }, text: 'Cloning the default branch' },
      preparing_setup: { summary: { step: 'setup' }, text: 'Running setup commands' },
      preparing_cleanup: { summary: { step: 'cleanup' }, text: 'Removing credentials' },
      preparing_other: { summary: { step: 'archive' }, text: 'Starting the builder' },
      capturing: { summary: { state: 'capturing' }, text: 'Capturing the snapshot' },
      publishing: { summary: { state: 'publishing' }, text: 'Publishing the snapshot' },
      stopping_succeeded: {
        summary: { state: 'stopping', outcome: 'succeeded' },
        text: 'Published; stopping the builder',
      },
      stopping_canceled: { summary: { state: 'stopping', outcome: 'canceled' }, text: 'Canceling' },
      stopping_cleanup_failing: {
        summary: { state: 'stopping', cleanup: 'failing' },
        text: 'Stopping the builder (retrying)',
      },
      stopping: { summary: { state: 'stopping' }, text: 'Stopping the builder' },
      succeeded: { summary: { state: 'succeeded' }, text: 'Succeeded' },
      failed: { summary: { state: 'failed' }, text: 'Failed' },
      canceled: { summary: { state: 'canceled' }, text: 'Canceled' },
      obsolete: { summary: { state: 'obsolete' }, text: 'Superseded' },
    };
    expect(Object.keys(cases).sort()).toEqual([...ENVIRONMENT_BUILD_STAGE_CODES].sort());
    for (const code of ENVIRONMENT_BUILD_STAGE_CODES) {
      const build = summary(cases[code].summary);
      expect(classifyEnvironmentBuildStage(build)).toBe(code);
      expect(buildStageLabel(build)).toBe(cases[code].text);
    }
  });

  it('presents every canonical failure reason through the shared descriptor', () => {
    const texts: Record<EnvironmentBuildFailureCode, string> = {
      clone_failed: 'The repository could not be cloned.',
      setup_failed: 'A setup command failed. See the build log.',
      setup_timeout: 'A setup command timed out. See the build log.',
      cleanup_failed: 'Credentials could not be removed, so no snapshot was taken.',
      capture_failed: 'The snapshot could not be captured.',
      capture_uncertain: 'The snapshot result was lost; the build was not published.',
      deadline: 'The build did not finish within 30 minutes.',
      builder_lost: 'The builder stopped reporting.',
      builder_start_failed: 'The builder could not start.',
      input_unavailable: 'The builder could not read its inputs.',
      repository_unauthorized: 'Repository access is no longer authorized.',
      actor_unauthorized: 'The person who started the build no longer has access.',
      account_blocked: 'This account is blocked.',
      billing_blocked: 'Builds need available credits.',
      billing_unavailable: 'Billing could not admit the build. Try again.',
      container_limit_reached: 'The concurrent container limit is reached.',
      configuration_changed: 'The configuration changed during the build.',
      runtime_changed: 'The runtime changed before the build could run.',
      snapshots_disabled: 'Snapshot builds are unavailable for this environment.',
      environment_deleted: 'The environment was deleted.',
      canceled: 'The build was canceled.',
      not_found: 'The environment was not found.',
      unsupported_provider: 'Snapshot builds are unavailable for this account.',
      unsupported: 'The environment build target is no longer supported.',
      sandbox_v1_not_enabled: 'Environment builds are not enabled for this account.',
      byoc_not_enrolled: 'Environment builds require an enrolled Bring Your Own Cloud connection.',
      byoc_or_paid_compute_required:
        'Environment builds require a ready Bring Your Own Cloud connection or paid managed compute.',
      provider_retired: 'This compute provider is no longer supported.',
      organization_access_revoked: 'Organization access was revoked.',
      network_secrets_require_cloudflare: 'Network secrets require a Cloudflare snapshot builder.',
      network_secret_configuration_invalid:
        'Network secret configuration is invalid. Check the allowed domains before rebuilding.',
      runtime: 'The selected runtime release could not be installed.',
      unknown: 'The build failed.',
    };
    expect(Object.keys(texts).sort()).toEqual([...ENVIRONMENT_BUILD_FAILURE_CODES].sort());
    const inputs: Record<EnvironmentBuildFailureCode, string> = {
      clone_failed: 'clone_failed',
      setup_failed: 'setup_failed',
      setup_timeout: 'setup_timeout',
      cleanup_failed: 'cleanup_failed',
      capture_failed: 'capture_failed',
      capture_uncertain: 'capture_uncertain',
      deadline: 'deadline',
      builder_lost: 'builder_lost',
      builder_start_failed: 'builder_start_failed',
      input_unavailable: 'input_unavailable',
      repository_unauthorized: 'repository_unauthorized',
      actor_unauthorized: 'actor_unauthorized',
      account_blocked: 'account_blocked',
      billing_blocked: 'billing_blocked',
      billing_unavailable: 'billing_unavailable',
      container_limit_reached: 'container_limit_reached',
      configuration_changed: 'configuration_changed',
      runtime_changed: 'runtime_changed',
      snapshots_disabled: 'snapshots_disabled',
      environment_deleted: 'environment_deleted',
      canceled: 'canceled',
      not_found: 'not_found',
      unsupported_provider: 'unsupported_provider',
      unsupported: 'unsupported',
      sandbox_v1_not_enabled: 'sandbox_v1_not_enabled',
      byoc_not_enrolled: 'byoc_not_enrolled',
      byoc_or_paid_compute_required: 'byoc_or_paid_compute_required',
      provider_retired: 'provider_retired',
      organization_access_revoked: 'organization_access_revoked',
      network_secrets_require_cloudflare: 'network_secrets_require_cloudflare',
      network_secret_configuration_invalid: 'network_secret_configuration_invalid',
      runtime: 'runtime_base_incompatible',
      unknown: 'a_reason_from_a_newer_worker',
    };
    for (const code of ENVIRONMENT_BUILD_FAILURE_CODES) {
      const reason = inputs[code];
      expect(classifyEnvironmentBuildFailure(reason)).toBe(code);
      expect(failureText(reason)).toBe(texts[code]);
    }
    expect(failureText(null)).toBeNull();
  });

  it('presents every canonical action through the shared descriptor', () => {
    const options = { canManage: true, hasUnsavedChanges: false };
    const active = summary({ state: 'capturing' });
    const cases = [
      {
        status: status(),
        options: { canManage: false, hasUnsavedChanges: false },
        expected: { kind: 'not_manager' as const },
        action: { kind: 'none', reason: 'Only managers can build snapshots.' },
      },
      {
        status: undefined,
        options,
        expected: { kind: 'loading' as const },
        action: { kind: 'none', reason: 'Loading build status.' },
      },
      {
        status: status({ supported: false, unsupportedReason: 'Not enabled' }),
        options,
        expected: { kind: 'unsupported' as const, unsupportedReason: 'Not enabled' },
        action: { kind: 'none', reason: 'Not enabled' },
      },
      {
        status: status({ activeBuild: summary({ state: 'stopping' }) }),
        options,
        expected: { kind: 'stopping' as const },
        action: { kind: 'none', reason: 'Wait for the builder to stop before building again.' },
      },
      {
        status: status({ activeBuild: active }),
        options,
        expected: { kind: 'cancel' as const, buildId: active.buildId },
        action: { kind: 'cancel', buildId: active.buildId },
      },
      {
        status: status(),
        options,
        expected: { kind: 'build' as const },
        action: { kind: 'build', disabledReason: null },
      },
      {
        status: status({ published: PUBLISHED }),
        options,
        expected: { kind: 'refresh' as const },
        action: { kind: 'refresh', disabledReason: null },
      },
    ];
    for (const testCase of cases) {
      expect(classifyEnvironmentBuildAction(testCase.status, testCase.options)).toEqual(
        testCase.expected
      );
      expect(buildAction(testCase.status, testCase.options)).toEqual(testCase.action);
    }
  });
});
