import {
  buildGitLabProjectAccessTokenSettingsUrl,
  buildGitLabProjectAccessTokenSettingsUrlFromReviewUrl,
  getCodeReviewActionRequiredCopy,
  getCodeReviewActionRequiredRecoveryHref,
} from './action-required-shared';

describe('getCodeReviewActionRequiredRecoveryHref', () => {
  it('routes GitLab project access recovery to the affected project token settings', () => {
    const projectUrl = 'https://gitlab.example.test/group/project/-/settings/access_tokens';

    expect(
      getCodeReviewActionRequiredRecoveryHref(
        'gitlab_project_access_required',
        'org-1',
        'gitlab',
        projectUrl
      )
    ).toBe(projectUrl);
  });

  it('falls back to GitLab Code Reviewer settings when project context is missing or unsafe', () => {
    expect(getCodeReviewActionRequiredRecoveryHref('gitlab_project_access_required')).toBe(
      '/code-reviews?platform=gitlab'
    );
    expect(getCodeReviewActionRequiredRecoveryHref('gitlab_project_access_required', 'org-1')).toBe(
      '/organizations/org-1/code-reviews?platform=gitlab'
    );
    expect(
      getCodeReviewActionRequiredRecoveryHref(
        'gitlab_project_access_required',
        'org-1',
        'gitlab',
        'javascript:alert(1)'
      )
    ).toBe('/organizations/org-1/code-reviews?platform=gitlab');
    expect(
      getCodeReviewActionRequiredRecoveryHref(
        'gitlab_project_access_required',
        'org-1',
        'gitlab',
        'http://gitlab.example.test/group/project/-/settings/access_tokens'
      )
    ).toBe('/organizations/org-1/code-reviews?platform=gitlab');
    expect(
      getCodeReviewActionRequiredRecoveryHref(
        'gitlab_project_access_required',
        'org-1',
        'gitlab',
        'https://gitlab.example.test/group/project/-/settings/members'
      )
    ).toBe('/organizations/org-1/code-reviews?platform=gitlab');
  });

  it('keeps existing recovery routes for other reasons', () => {
    expect(getCodeReviewActionRequiredRecoveryHref('github_installation_required', 'org-1')).toBe(
      '/organizations/org-1/integrations/github'
    );
    expect(getCodeReviewActionRequiredRecoveryHref('byok_invalid_key', 'org-1')).toBe(
      '/organizations/org-1/byok'
    );
    expect(
      getCodeReviewActionRequiredRecoveryHref(
        'selected_model_unavailable',
        'org-1',
        'gitlab',
        'https://gitlab.example.test/ignored'
      )
    ).toBe('/organizations/org-1/code-reviews?platform=gitlab');
  });
});

describe('GitLab project access token settings URL helpers', () => {
  it('builds a project settings URL from a valid project path and safe HTTPS instance URL', () => {
    expect(
      buildGitLabProjectAccessTokenSettingsUrl(
        'https://GitLab.Example.test/gitlab/',
        'group/subgroup/project'
      )
    ).toBe('https://gitlab.example.test/gitlab/group/subgroup/project/-/settings/access_tokens');
  });

  it('rejects invalid project paths and unsafe instance URLs', () => {
    expect(
      buildGitLabProjectAccessTokenSettingsUrl('https://gitlab.example.test', 'group/../project')
    ).toBeUndefined();
    expect(
      buildGitLabProjectAccessTokenSettingsUrl('https://gitlab.example.test', 'project')
    ).toBeUndefined();
    const urlWithUsername = new URL('https://gitlab.example.test');
    urlWithUsername.username = 'demo';
    expect(
      buildGitLabProjectAccessTokenSettingsUrl(urlWithUsername.toString(), 'group/project')
    ).toBeUndefined();
    expect(
      buildGitLabProjectAccessTokenSettingsUrl('http://gitlab.example.test', 'group/project')
    ).toBeUndefined();
  });

  it('derives the project settings URL from a GitLab merge request URL', () => {
    expect(
      buildGitLabProjectAccessTokenSettingsUrlFromReviewUrl(
        'group/project',
        'https://gitlab.example.test/gitlab/group/project/-/merge_requests/7'
      )
    ).toBe('https://gitlab.example.test/gitlab/group/project/-/settings/access_tokens');
    expect(
      buildGitLabProjectAccessTokenSettingsUrlFromReviewUrl(
        'group/project',
        'https://github.com/group/project/pull/7'
      )
    ).toBeUndefined();
  });
});

describe('getCodeReviewActionRequiredCopy', () => {
  it('names the affected GitLab project and keeps generic wording otherwise', () => {
    expect(
      getCodeReviewActionRequiredCopy('gitlab_project_access_required', 'group/project').description
    ).toContain('for project group/project.');
    expect(getCodeReviewActionRequiredCopy('gitlab_project_access_required').description).toContain(
      'for this project.'
    );
  });
});
