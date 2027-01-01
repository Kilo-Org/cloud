import { describe, expect, it } from 'vitest';
import { SUPPORT_EMAIL } from '../support';

import {
  BYOK_INVALID_KEY_MESSAGE,
  BYOK_OPENCODE_GO_PERMISSION_DENIED_MESSAGE,
  BYOK_PERMISSION_DENIED_MESSAGE,
  CODE_REVIEW_ACTION_REQUIRED_REASONS,
  GITLAB_PROJECT_ACCESS_TOKEN_PERMISSION_MESSAGE,
  NO_ELIGIBLE_PROVIDER_CAN_SERVE_SELECTED_MODEL_MESSAGE,
  REQUESTED_MODEL_NOT_ALLOWED_FOR_TEAM_MESSAGE,
  REPOSITORY_CLONE_TIMEOUT_MESSAGE,
  SELECTED_MODEL_UNAVAILABLE_MESSAGE,
  buildGitLabBotTokenGroupPlanMessage,
  buildGitLabBotTokenMaintainerRoleMessage,
  buildGitLabProjectAccessTokenDisabledMessage,
  buildGitLabProjectAccessTokenGroupPlanMessage,
  buildGitLabProjectAccessTokenMaintainerRoleMessage,
  buildGitLabReviewProjectAccessTokenMaintainerRoleMessage,
  classifyCodeReviewActionRequiredFailure,
  getCodeReviewActionRequiredCopy,
  getGitLabProjectAccessTokenSettingsUrl,
  isCodeReviewActionRequiredReason,
  isGitLabMaintainerRoleRefusalMessage,
  isGitLabProjectAccessTokenGroupPlanRefusalMessage,
  isGitLabProjectAccessTokenPermissionRefusal,
  isRepositoryCloneTimeoutMessage,
  isSelectedModelActionRequiredMessage,
  isSelectedModelUnavailableMessage,
} from './action-required';

describe('isCodeReviewActionRequiredReason', () => {
  it.each(CODE_REVIEW_ACTION_REQUIRED_REASONS)('accepts canonical reason %s', reason => {
    expect(isCodeReviewActionRequiredReason(reason)).toBe(true);
  });

  it.each([null, undefined, '', 'constructor', 'toString', '__proto__', 'future_reason'])(
    'rejects non-canonical reason %s',
    reason => {
      expect(isCodeReviewActionRequiredReason(reason)).toBe(false);
    }
  );
});

describe('getCodeReviewActionRequiredCopy', () => {
  it.each(['github_ip_allow_list', 'repeated_repository_clone_timeout'] as const)(
    'includes the shared support email for %s',
    reason => {
      expect(getCodeReviewActionRequiredCopy(reason).description).toContain(SUPPORT_EMAIL);
    }
  );

  it('keeps generic GitLab copy when no project context is provided', () => {
    const copy = getCodeReviewActionRequiredCopy('gitlab_project_access_required');
    expect(copy.description).toBe(
      'Code Reviewer was disabled because Kilo cannot create a GitLab Project Access Token for this project. Grant Maintainer access or enable Project Access Tokens, then enable Code Reviewer again.'
    );
    expect(copy.recoveryLabel).toBe('Contact support');
  });

  it('names the affected GitLab project and links to its access token settings', () => {
    const copy = getCodeReviewActionRequiredCopy('gitlab_project_access_required', {
      projectFullName: ' group/sub/project ',
      projectUrl: 'https://gitlab.example.com/group/sub/project/',
    });
    expect(copy.description).toContain('Access Token for group/sub/project.');
    expect(copy.recoveryLabel).toBe('Open project access token settings');
    expect(
      getGitLabProjectAccessTokenSettingsUrl('https://gitlab.example.com/group/sub/project/')
    ).toBe('https://gitlab.example.com/group/sub/project/-/settings/access_tokens');
  });

  it('falls back to support copy when the GitLab project URL is missing or not http(s)', () => {
    for (const projectUrl of [
      undefined,
      '',
      'javascript:alert(1)',
      'https://gitlab.example.com/group/project bad',
      'https://gitlab.example.com/group/project?ref=main',
      'https://gitlab.example.com/group/project#readme',
    ]) {
      const copy = getCodeReviewActionRequiredCopy('gitlab_project_access_required', {
        projectFullName: 'group/project',
        projectUrl,
      });
      expect(copy.recoveryLabel).toBe('Contact support');
      expect(getGitLabProjectAccessTokenSettingsUrl(projectUrl)).toBeUndefined();
    }
  });

  it('returns a non-empty title, description, and recovery label for every reason', () => {
    for (const reason of CODE_REVIEW_ACTION_REQUIRED_REASONS) {
      const copy = getCodeReviewActionRequiredCopy(reason);
      expect(copy.title).toBeTruthy();
      expect(copy.description).toBeTruthy();
      expect(copy.recoveryLabel).toBeTruthy();
    }
  });

  it('maps each reason to its recovery label', () => {
    expect(getCodeReviewActionRequiredCopy('github_installation_required').recoveryLabel).toBe(
      'Update GitHub App'
    );
    expect(getCodeReviewActionRequiredCopy('github_ip_allow_list').recoveryLabel).toBe(
      'Contact support'
    );
    expect(getCodeReviewActionRequiredCopy('gitlab_project_access_required').recoveryLabel).toBe(
      'Contact support'
    );
    expect(getCodeReviewActionRequiredCopy('byok_invalid_key').recoveryLabel).toBe(
      'Update BYOK settings'
    );
    expect(getCodeReviewActionRequiredCopy('selected_model_unavailable').recoveryLabel).toBe(
      'Update Code Reviewer settings'
    );
    expect(getCodeReviewActionRequiredCopy('repeated_repository_clone_timeout').recoveryLabel).toBe(
      'Contact support'
    );
  });
});

describe('action-required failure contract', () => {
  it('keeps producer sentences byte-identical', () => {
    expect(SELECTED_MODEL_UNAVAILABLE_MESSAGE).toBe(
      'Selected model is not available for this cloud agent session'
    );
    expect(REQUESTED_MODEL_NOT_ALLOWED_FOR_TEAM_MESSAGE).toBe(
      'The requested model is not allowed for your team.'
    );
    expect(NO_ELIGIBLE_PROVIDER_CAN_SERVE_SELECTED_MODEL_MESSAGE).toBe(
      'No eligible provider can serve the selected model.'
    );
    expect(BYOK_INVALID_KEY_MESSAGE).toBe(
      '[BYOK] Your API key is invalid or has been revoked. Please check your API key configuration.'
    );
    expect(BYOK_PERMISSION_DENIED_MESSAGE).toBe(
      '[BYOK] Your API key does not have permission to access this model. Please check your API key permissions.'
    );
    expect(BYOK_OPENCODE_GO_PERMISSION_DENIED_MESSAGE).toBe(
      '[BYOK] Your API key does not have permission to access this model. Some OpenCode Go models require opting in to data collection or region-specific inference in OpenCode Go.'
    );
    expect(GITLAB_PROJECT_ACCESS_TOKEN_PERMISSION_MESSAGE).toBe(
      'User does not have permission to create project access token'
    );
    expect(REPOSITORY_CLONE_TIMEOUT_MESSAGE).toBe('Repository clone timed out');
    expect(buildGitLabProjectAccessTokenMaintainerRoleMessage(123)).toBe(
      'Insufficient permissions to create Project Access Token for project 123. Requires Maintainer role or higher.'
    );
    expect(buildGitLabProjectAccessTokenGroupPlanMessage(123)).toBe(
      'Insufficient permissions to create Project Access Token for project 123. Check that the group plan and settings allow project access tokens.'
    );
    expect(buildGitLabProjectAccessTokenDisabledMessage(123)).toBe(
      'Project 123 not found or Project Access Tokens are disabled for this project.'
    );
    expect(buildGitLabBotTokenMaintainerRoleMessage(123)).toBe(
      'Cannot create bot token for project 123. You need Maintainer role or higher.'
    );
    expect(buildGitLabBotTokenGroupPlanMessage(123)).toBe(
      'Cannot create bot token for project 123. Check that the group plan and settings allow project access tokens.'
    );
    expect(buildGitLabReviewProjectAccessTokenMaintainerRoleMessage('owner/repo', 'denied')).toBe(
      'Cannot create Project Access Token for GitLab code review. You need Maintainer role or higher on project owner/repo. Error: denied'
    );
  });

  it('classifies canonical producer sentences', () => {
    expect(classifyCodeReviewActionRequiredFailure(SELECTED_MODEL_UNAVAILABLE_MESSAGE)).toBe(
      'selected_model_unavailable'
    );
    expect(
      classifyCodeReviewActionRequiredFailure(REQUESTED_MODEL_NOT_ALLOWED_FOR_TEAM_MESSAGE)
    ).toBe('selected_model_unavailable');
    expect(
      classifyCodeReviewActionRequiredFailure(
        `${NO_ELIGIBLE_PROVIDER_CAN_SERVE_SELECTED_MODEL_MESSAGE} Select another model.`
      )
    ).toBe('selected_model_unavailable');
    expect(classifyCodeReviewActionRequiredFailure(BYOK_INVALID_KEY_MESSAGE)).toBe(
      'byok_invalid_key'
    );
    expect(classifyCodeReviewActionRequiredFailure(BYOK_PERMISSION_DENIED_MESSAGE)).toBe(
      'byok_invalid_key'
    );
    expect(
      classifyCodeReviewActionRequiredFailure(BYOK_OPENCODE_GO_PERMISSION_DENIED_MESSAGE)
    ).toBe('byok_invalid_key');
    expect(
      classifyCodeReviewActionRequiredFailure(GITLAB_PROJECT_ACCESS_TOKEN_PERMISSION_MESSAGE)
    ).toBe('gitlab_project_access_required');
    expect(
      classifyCodeReviewActionRequiredFailure(
        buildGitLabProjectAccessTokenMaintainerRoleMessage(123)
      )
    ).toBe('gitlab_project_access_required');
    expect(
      classifyCodeReviewActionRequiredFailure(buildGitLabProjectAccessTokenGroupPlanMessage(123))
    ).toBe('gitlab_project_access_required');
    expect(
      classifyCodeReviewActionRequiredFailure(buildGitLabProjectAccessTokenDisabledMessage(123))
    ).toBe('gitlab_project_access_required');
    expect(
      classifyCodeReviewActionRequiredFailure(
        `Failed to create Project Access Token for GitLab code review on owner/repo. Error: ${buildGitLabBotTokenMaintainerRoleMessage(123)}`
      )
    ).toBe('gitlab_project_access_required');
    expect(
      classifyCodeReviewActionRequiredFailure(
        `Failed to create Project Access Token for GitLab code review on owner/repo. Error: ${buildGitLabBotTokenGroupPlanMessage(123)}`
      )
    ).toBe('gitlab_project_access_required');
    expect(
      classifyCodeReviewActionRequiredFailure(
        buildGitLabReviewProjectAccessTokenMaintainerRoleMessage('owner/repo', 'denied')
      )
    ).toBe('gitlab_project_access_required');
  });

  it('matches literal legacy producer wording independently of the constants', () => {
    expect(
      classifyCodeReviewActionRequiredFailure(
        'Selected model is not available for this cloud agent session'
      )
    ).toBe('selected_model_unavailable');
    expect(
      classifyCodeReviewActionRequiredFailure(
        'Not Found: The requested model is not allowed for your team.'
      )
    ).toBe('selected_model_unavailable');
    expect(
      classifyCodeReviewActionRequiredFailure(
        'Not Found: The requested model is not allowed for your team'
      )
    ).toBe('selected_model_unavailable');
    expect(
      classifyCodeReviewActionRequiredFailure(
        '[BYOK] Your API key does not have permission to access this model. Some OpenCode Go models require opting in to data collection or region-specific inference in OpenCode Go.'
      )
    ).toBe('byok_invalid_key');
  });

  it('shares predicates for producer and consumer matching', () => {
    expect(isSelectedModelUnavailableMessage(SELECTED_MODEL_UNAVAILABLE_MESSAGE)).toBe(true);
    expect(
      isSelectedModelUnavailableMessage(
        'selected model is not available for this cloud agent session'
      )
    ).toBe(true);
    expect(
      isSelectedModelActionRequiredMessage(
        'Not Found: {"error_type":"provider_not_allowed","message":"No eligible provider can serve the selected model."}'
      )
    ).toBe(true);
    expect(isRepositoryCloneTimeoutMessage(REPOSITORY_CLONE_TIMEOUT_MESSAGE)).toBe(true);
    expect(
      isRepositoryCloneTimeoutMessage('Repository clone timed out: termination hard_timeout')
    ).toBe(true);
    expect(isRepositoryCloneTimeoutMessage('Repository clone failed')).toBe(false);
    expect(
      isGitLabProjectAccessTokenPermissionRefusal(
        '400 Bad request - User does not have permission to create project access token'
      )
    ).toBe(true);
    expect(
      isGitLabProjectAccessTokenGroupPlanRefusalMessage(
        'Check that the group plan and settings allow project access tokens.'
      )
    ).toBe(true);
    expect(
      isGitLabProjectAccessTokenGroupPlanRefusalMessage(
        'Forbidden: group plan and settings allow project access tokens'
      )
    ).toBe(true);
    expect(
      isGitLabMaintainerRoleRefusalMessage(
        'Cannot create bot token for project 123. You need Maintainer role or higher.'
      )
    ).toBe(true);
  });
});
