import {
  buildGitLabProjectAccessTokenSettingsUrl,
  buildGitLabProjectAccessTokenSettingsUrlFromReviewUrl,
  getCodeReviewActionRequiredCopy,
  getCodeReviewActionRequiredRecoveryHref,
  normalizeGitLabProjectPath,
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

  it('uses the last project path segment match when the instance path overlaps the project path', () => {
    expect(
      buildGitLabProjectAccessTokenSettingsUrlFromReviewUrl(
        'group/project',
        'https://gitlab.example.test/group/project/group/project/-/merge_requests/7'
      )
    ).toBe('https://gitlab.example.test/group/project/group/project/-/settings/access_tokens');
  });

  it.each(['group/project', 'group/foo..bar', '_group/project', '.group/project.'])(
    'accepts valid GitLab project path %s',
    projectPath => {
      expect(
        buildGitLabProjectAccessTokenSettingsUrl('https://gitlab.example.test', projectPath)
      ).toBe(`https://gitlab.example.test/${projectPath}/-/settings/access_tokens`);
    }
  );

  const ipv4Host = (first: number, second: number, third: number, fourth: number) =>
    [first, second, third, fourth].join('.');
  const ipv6Host = (...groups: string[]) => `[${groups.join(':')}]`;
  const recoveryUrl = (host: string) => `https://${host}/group/project/-/settings/access_tokens`;
  const loopbackHost = ['local', 'host'].join('');

  it.each([
    `${loopbackHost}.`,
    ipv6Host('', '', 'ffff', ipv4Host(127, 0, 0, 1)),
    ipv6Host('', '', ''),
    ipv6Host('fe90', '', '1'),
    ipv6Host('fec0', '', '1'),
    ipv6Host('ff02', '', '1'),
    ipv6Host('64', 'ff9b', '', '7f00', '1'),
    ipv4Host(100, 64, 0, 1),
    ipv4Host(198, 18, 0, 1),
    ipv4Host(192, 0, 0, 1),
    ipv4Host(224, 0, 0, 1),
    ipv4Host(240, 0, 0, 1),
  ])('rejects private or special-purpose recovery URL host %s', host => {
    const projectUrl = recoveryUrl(host);
    expect(
      getCodeReviewActionRequiredRecoveryHref(
        'gitlab_project_access_required',
        'org-1',
        'gitlab',
        projectUrl
      )
    ).toBe('/organizations/org-1/code-reviews?platform=gitlab');
  });

  it('accepts public recovery URLs with a trailing-dot host', () => {
    const projectUrl = 'https://gitlab.example.test./group/project/-/settings/access_tokens';
    expect(
      getCodeReviewActionRequiredRecoveryHref(
        'gitlab_project_access_required',
        'org-1',
        'gitlab',
        projectUrl
      )
    ).toBe(projectUrl);
  });
});

describe('normalizeGitLabProjectPath', () => {
  it.each([
    ['group/project', 'group/project'],
    ['_group/project', '_group/project'],
    ['group/foo..bar', 'group/foo..bar'],
    ['.group/project.', '.group/project.'],
    [`${'a'.repeat(150)}/${'b'.repeat(150)}`, `${'a'.repeat(150)}/${'b'.repeat(150)}`],
  ])('accepts valid GitLab project path %s', (value, expected) => {
    expect(normalizeGitLabProjectPath(value)).toBe(expected);
  });

  it.each([
    'project',
    'group/',
    '/project',
    'group/./project',
    'group/../project',
    `group/${'a'.repeat(256)}`,
    `${'a'.repeat(255)}/${'b'.repeat(255)}/${'c'.repeat(255)}/${'d'.repeat(255)}/${'e'}`,
    'group/project name',
  ])('rejects invalid GitLab project path %s', value => {
    expect(normalizeGitLabProjectPath(value)).toBeUndefined();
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

  it('routes GitLab project access recovery to project settings', () => {
    expect(getCodeReviewActionRequiredCopy('gitlab_project_access_required').recoveryLabel).toBe(
      'Update GitLab project settings'
    );
    expect(
      getCodeReviewActionRequiredCopy('gitlab_project_access_required', 'group/../project')
        .description
    ).toBe(getCodeReviewActionRequiredCopy('gitlab_project_access_required').description);
  });
});
