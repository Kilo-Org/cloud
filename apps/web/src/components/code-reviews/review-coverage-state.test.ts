import { describe, expect, it } from '@jest/globals';
import { getReviewCoverageState, type ReviewCoverageInput } from './review-coverage-state';

const base: ReviewCoverageInput = {
  connection: 'connected',
  isEnabled: true,
  scopeMode: 'all',
  accessibleRepositoryCount: 3,
  selectedRepositoryCount: 0,
  hasUnsavedScopeChanges: false,
  platformLabel: 'GitHub',
  prLabel: 'pull requests',
};

describe('getReviewCoverageState', () => {
  it('reports active coverage when connected, enabled, and all repositories are accessible', () => {
    const state = getReviewCoverageState(base);

    expect(state.badgeLabel).toBe('Active');
    expect(state.badgeVariant).toBe('new');
    expect(state.enablementDescription).toBe(
      'Automatically review pull requests when they are opened or updated.'
    );
    expect(state.repositoriesSummary).toBe(
      'All 3 accessible repositories are reviewed automatically.'
    );
    expect(state.emptySelectionAlert).toBeNull();
    expect(state.reviewsActive).toBe(true);
  });

  it('reports checking connection while repositories load', () => {
    const state = getReviewCoverageState({ ...base, connection: 'loading' });

    expect(state.badgeLabel).toBe('Checking connection');
    expect(state.badgeVariant).toBe('secondary');
    expect(state.enablementDescription).toContain('Checking whether GitHub is connected');
    expect(state.repositoriesSummary).toBe(
      'Repository list is loading. Review coverage cannot be confirmed yet.'
    );
    expect(state.reviewsActive).toBe(false);
  });

  it('reports unavailable status when the repository list fails to load', () => {
    const state = getReviewCoverageState({ ...base, connection: 'error' });

    expect(state.badgeLabel).toBe('Status unavailable');
    expect(state.badgeVariant).toBe('warning');
    expect(state.enablementDescription).toBe(
      'Repository status could not be loaded, so review coverage cannot be confirmed until GitHub repositories can be checked.'
    );
    expect(state.repositoriesSummary).toBe(
      'Repository list could not be loaded. Review coverage cannot be confirmed until it loads.'
    );
    expect(state.reviewsActive).toBe(false);
  });

  it('does not claim automatic reviews when the integration is disconnected', () => {
    const state = getReviewCoverageState({ ...base, connection: 'disconnected', isEnabled: false });

    expect(state.badgeLabel).toBe('Not connected');
    expect(state.badgeVariant).toBe('warning');
    expect(state.enablementDescription).toContain(
      'pull requests are not reviewed automatically yet'
    );
    expect(state.repositoriesSummary).toBe(
      'GitHub is not connected, so no repositories are currently configured for automatic reviews.'
    );
    expect(state.reviewsActive).toBe(false);
    expect(state.emptySelectionAlert).toBeNull();
  });

  it('keeps saved selection guidance when disconnected in selected scope', () => {
    const state = getReviewCoverageState({
      ...base,
      connection: 'disconnected',
      scopeMode: 'selected',
      selectedRepositoryCount: 2,
    });

    expect(state.repositoriesSummary).toBe(
      'GitHub is not connected. Your saved repository selection is kept, but automatic reviews will not run until it is connected.'
    );
  });

  it('does not claim automatic reviews when connected but Code Reviewer is off', () => {
    const state = getReviewCoverageState({
      ...base,
      isEnabled: false,
      scopeMode: 'all',
      accessibleRepositoryCount: 3,
    });

    expect(state.badgeLabel).toBe('Off');
    expect(state.badgeVariant).toBe('secondary');
    expect(state.enablementDescription).toBe(
      'Code Reviewer is off. Once enabled, it will automatically review pull requests in the configured scope when they are opened or updated.'
    );
    expect(state.repositoriesSummary).toBe(
      'All 3 accessible repositories are configured for automatic reviews, but Code Reviewer is off. Enable it above to start reviewing.'
    );
    expect(state.reviewsActive).toBe(false);
  });

  it('uses singular copy for a single accessible repository', () => {
    const state = getReviewCoverageState({ ...base, accessibleRepositoryCount: 1 });

    expect(state.repositoriesSummary).toBe('1 accessible repository is reviewed automatically.');
  });

  it('flags an empty all-repositories scope when enabled', () => {
    const state = getReviewCoverageState({ ...base, accessibleRepositoryCount: 0 });

    expect(state.badgeLabel).toBe('No repositories');
    expect(state.badgeVariant).toBe('warning');
    expect(state.enablementDescription).toContain('No repositories are accessible');
    expect(state.repositoriesSummary).toBe(
      'No repositories are accessible to the GitHub integration, so nothing is reviewed yet.'
    );
    expect(state.reviewsActive).toBe(false);
    expect(state.emptySelectionAlert).toBeNull();
  });

  it('warns and returns inline guidance when selected scope has no repositories chosen', () => {
    const state = getReviewCoverageState({
      ...base,
      scopeMode: 'selected',
      selectedRepositoryCount: 0,
    });

    expect(state.badgeLabel).toBe('No repositories selected');
    expect(state.badgeVariant).toBe('warning');
    expect(state.enablementDescription).toContain('No repositories are selected');
    expect(state.repositoriesSummary).toBe(
      'No repositories are selected, so nothing is reviewed yet.'
    );
    expect(state.emptySelectionAlert).toEqual({
      title: 'No repositories selected',
      description:
        'Select at least one GitHub repository below to review repositories in the selected scope.',
    });
    expect(state.reviewsActive).toBe(false);
  });

  it('reports no accessible repositories for selected scope when none can be listed', () => {
    const state = getReviewCoverageState({
      ...base,
      scopeMode: 'selected',
      accessibleRepositoryCount: 0,
      selectedRepositoryCount: 0,
    });

    expect(state.badgeLabel).toBe('No repositories');
    expect(state.badgeVariant).toBe('warning');
    expect(state.enablementDescription).toContain('No repositories are accessible');
    expect(state.repositoriesSummary).toBe(
      'No repositories are accessible to the GitHub integration, so nothing is reviewed yet.'
    );
    expect(state.emptySelectionAlert).toBeNull();
    expect(state.reviewsActive).toBe(false);
  });

  it('requires accessible repositories for selected coverage even with a stored selection', () => {
    const state = getReviewCoverageState({
      ...base,
      scopeMode: 'selected',
      accessibleRepositoryCount: 0,
      selectedRepositoryCount: 2,
    });

    expect(state.badgeLabel).toBe('No repositories');
    expect(state.reviewsActive).toBe(false);
    expect(state.repositoriesSummary).not.toContain('reviewed automatically');
  });

  it('reports active coverage for a non-empty selected scope', () => {
    const state = getReviewCoverageState({
      ...base,
      scopeMode: 'selected',
      selectedRepositoryCount: 2,
    });

    expect(state.badgeLabel).toBe('Active');
    expect(state.repositoriesSummary).toBe(
      '2 selected repositories are reviewed automatically. Turn off a repository to stop automatic reviews for it. Its per-repository settings stay below.'
    );
    expect(state.emptySelectionAlert).toBeNull();
    expect(state.reviewsActive).toBe(true);
  });

  it('does not claim selected repositories are reviewed while Code Reviewer is off', () => {
    const state = getReviewCoverageState({
      ...base,
      scopeMode: 'selected',
      selectedRepositoryCount: 1,
      isEnabled: false,
    });

    expect(state.badgeLabel).toBe('Off');
    expect(state.repositoriesSummary).toBe(
      '1 selected repository is configured for automatic reviews, but Code Reviewer is off. Enable it above to start reviewing.'
    );
  });

  it('adds an unsaved-changes note only while reviews are active', () => {
    const active = getReviewCoverageState({ ...base, hasUnsavedScopeChanges: true });
    expect(active.enablementDescription).toContain(
      'Save your pending repository scope changes to apply them.'
    );
    expect(active.repositoriesSummary).toContain('Save your unsaved scope changes to apply them.');

    const off = getReviewCoverageState({ ...base, isEnabled: false, hasUnsavedScopeChanges: true });
    expect(off.enablementDescription).not.toContain('Save your pending repository scope changes');
    expect(off.repositoriesSummary).not.toContain('Save your unsaved scope changes');
  });

  it('keeps saved active coverage while an unsaved draft deselects every repository', () => {
    const state = getReviewCoverageState({
      ...base,
      scopeMode: 'all',
      accessibleRepositoryCount: 3,
      draftScopeMode: 'selected',
      draftSelectedRepositoryCount: 0,
      hasUnsavedScopeChanges: true,
    });

    expect(state.badgeLabel).toBe('Active');
    expect(state.reviewsActive).toBe(true);
    expect(state.repositoriesSummary).toBe(
      'All 3 accessible repositories are reviewed automatically. Save your unsaved scope changes to apply them.'
    );
    expect(state.enablementDescription).toContain(
      'Save your pending repository scope changes to apply them.'
    );
    expect(state.emptySelectionAlert).not.toBeNull();
  });

  it('does not claim saved selected coverage for unsaved draft selections', () => {
    const state = getReviewCoverageState({
      ...base,
      scopeMode: 'selected',
      accessibleRepositoryCount: 3,
      selectedRepositoryCount: 0,
      draftScopeMode: 'selected',
      draftSelectedRepositoryCount: 2,
      hasUnsavedScopeChanges: true,
    });

    expect(state.badgeLabel).toBe('No repositories selected');
    expect(state.reviewsActive).toBe(false);
    expect(state.repositoriesSummary).toBe(
      'No repositories are selected, so nothing is reviewed yet.'
    );
    expect(state.repositoriesSummary).not.toContain('2 selected repositories');
    expect(state.emptySelectionAlert).toBeNull();
  });

  it('uses platform-provided merge request copy for GitLab', () => {
    const state = getReviewCoverageState({
      ...base,
      platformLabel: 'GitLab',
      prLabel: 'merge requests',
      scopeMode: 'selected',
      selectedRepositoryCount: 0,
    });

    expect(state.enablementDescription).toContain('merge requests');
    expect(state.emptySelectionAlert?.description).toContain('GitLab repository');
  });
});
