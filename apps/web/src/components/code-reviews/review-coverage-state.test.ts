import { describe, expect, it } from '@jest/globals';
import { resolveReviewCoverageState } from './review-coverage-state';

const base = {
  integrationInstalled: true,
  isLoadingRepositories: false,
  hasRepositoryError: false,
  isEnabled: true,
  repositorySelectionMode: 'all' as const,
  accessibleRepositoryCount: 3,
  selectedRepositoryCount: 0,
  platformLabel: 'GitHub',
  pullRequestLabel: 'pull requests',
};

describe('resolveReviewCoverageState', () => {
  it('reports not connected and never claims active coverage when the integration is absent', () => {
    for (const repositorySelectionMode of ['all', 'selected'] as const) {
      for (const isEnabled of [true, false]) {
        const state = resolveReviewCoverageState({
          ...base,
          integrationInstalled: false,
          repositorySelectionMode,
          isEnabled,
        });
        expect(state.status).toBe('not-connected');
        expect(state.badge).toEqual({ label: 'Not connected', variant: 'warning' });
        expect(state.hasActiveCoverage).toBe(false);
        expect(state.coverageSummary).not.toMatch(/reviewed automatically|cover all accessible/i);
        expect(state.repositoriesHelper).toContain('is not connected');
        expect(state.enableDescription).toContain('no repositories are covered');
      }
    }
  });

  it('reports Off and describes configured scope once enabled when Code Reviewer is disabled', () => {
    const allState = resolveReviewCoverageState({ ...base, isEnabled: false });
    expect(allState.status).toBe('off');
    expect(allState.badge).toEqual({ label: 'Off', variant: 'secondary' });
    expect(allState.hasActiveCoverage).toBe(false);
    expect(allState.coverageSummary).toContain('Configured scope: all 3 accessible repositories');
    expect(allState.coverageSummary).toContain('start when Code Reviewer is enabled');
    expect(allState.enableDescription).not.toMatch(
      /reviewed automatically|Automatic reviews cover/i
    );

    const selectedState = resolveReviewCoverageState({
      ...base,
      isEnabled: false,
      repositorySelectionMode: 'selected',
      selectedRepositoryCount: 2,
    });
    expect(selectedState.status).toBe('off');
    expect(selectedState.badge.label).toBe('Off');
    expect(selectedState.hasActiveCoverage).toBe(false);
    expect(selectedState.coverageSummary).toContain('2 of 3 selected repositories');
    expect(selectedState.enableDescription).toContain('Once enabled');
  });

  it('reports Active with the accessible count for all repositories when connected and enabled', () => {
    const state = resolveReviewCoverageState(base);
    expect(state.status).toBe('active');
    expect(state.badge).toEqual({ label: 'Active', variant: 'new' });
    expect(state.hasActiveCoverage).toBe(true);
    expect(state.coverageSummary).toBe('Automatic reviews cover all accessible repositories (3).');
    expect(state.enableDescription).toContain(
      'Automatic reviews cover all accessible repositories (3)'
    );
  });

  it('reports zero coverage when selected scope has no repositories chosen', () => {
    const enabledState = resolveReviewCoverageState({
      ...base,
      repositorySelectionMode: 'selected',
      selectedRepositoryCount: 0,
    });
    expect(enabledState.status).toBe('no-selection');
    expect(enabledState.badge).toEqual({
      label: 'No repositories selected',
      variant: 'warning',
    });
    expect(enabledState.hasActiveCoverage).toBe(false);
    expect(enabledState.coverageSummary).toContain(
      'Zero repositories are currently covered for automatic reviews'
    );

    const disabledState = resolveReviewCoverageState({
      ...base,
      isEnabled: false,
      repositorySelectionMode: 'selected',
      selectedRepositoryCount: 0,
    });
    expect(disabledState.status).toBe('off');
    expect(disabledState.badge).toEqual({ label: 'Off', variant: 'secondary' });
    expect(disabledState.hasActiveCoverage).toBe(false);
    expect(disabledState.coverageSummary).toContain('Zero repositories are currently covered');
  });

  it('reports Active for selected scope with chosen repositories', () => {
    const state = resolveReviewCoverageState({
      ...base,
      repositorySelectionMode: 'selected',
      selectedRepositoryCount: 2,
    });
    expect(state.status).toBe('active');
    expect(state.badge).toEqual({ label: 'Active', variant: 'new' });
    expect(state.hasActiveCoverage).toBe(true);
    expect(state.coverageSummary).toContain('Automatic reviews cover 2 of 3 selected repositories');
  });

  it('distinguishes loading, error, and empty repository states', () => {
    const loading = resolveReviewCoverageState({ ...base, isLoadingRepositories: true });
    expect(loading.status).toBe('loading');
    expect(loading.badge.label).toBe('Loading');
    expect(loading.hasActiveCoverage).toBe(false);

    const error = resolveReviewCoverageState({ ...base, hasRepositoryError: true });
    expect(error.status).toBe('error');
    expect(error.badge).toEqual({ label: 'Unavailable', variant: 'destructive' });
    expect(error.repositoriesHelper).toContain('Retry');
    expect(error.hasActiveCoverage).toBe(false);

    const empty = resolveReviewCoverageState({ ...base, accessibleRepositoryCount: 0 });
    expect(empty.status).toBe('no-repositories');
    expect(empty.badge).toEqual({ label: 'No repositories', variant: 'warning' });
    expect(empty.hasActiveCoverage).toBe(false);
  });
});
