import type { PlatformIntegration } from '@kilocode/db/schema';
import { DEFAULT_GITLAB_INSTANCE_URL } from '@/lib/integrations/platforms/gitlab/instance-url';
import { getGitLabInstanceUrl } from './gitlab-access';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@/lib/bot-users/bot-user-service', () => ({ getBotUserId: jest.fn() }));
jest.mock('@/lib/integrations/gitlab-service', () => ({
  getValidGitLabProjectAccessToken: jest.fn(),
  getValidGitLabToken: jest.fn(),
}));
jest.mock('../db/gitlab-review-identity', () => ({
  gitLabReviewInstanceCondition: jest.fn(),
}));

function integrationWithMetadata(metadata: unknown): PlatformIntegration {
  return { metadata } as unknown as PlatformIntegration;
}

test('returns the configured GitLab instance URL', () => {
  const integration = integrationWithMetadata({
    gitlab_instance_url: 'https://gitlab.example.com',
  });

  expect(getGitLabInstanceUrl(integration)).toBe('https://gitlab.example.com');
});

test('falls back to the default instance URL for missing metadata', () => {
  expect(getGitLabInstanceUrl(integrationWithMetadata(null))).toBe(DEFAULT_GITLAB_INSTANCE_URL);
  expect(getGitLabInstanceUrl(integrationWithMetadata(undefined))).toBe(
    DEFAULT_GITLAB_INSTANCE_URL
  );
});

test('falls back to the default instance URL for non-object metadata and empty values', () => {
  expect(getGitLabInstanceUrl(integrationWithMetadata('https://gitlab.example.com'))).toBe(
    DEFAULT_GITLAB_INSTANCE_URL
  );
  expect(getGitLabInstanceUrl(integrationWithMetadata(['https://gitlab.example.com']))).toBe(
    DEFAULT_GITLAB_INSTANCE_URL
  );
  expect(getGitLabInstanceUrl(integrationWithMetadata({ gitlab_instance_url: '' }))).toBe(
    DEFAULT_GITLAB_INSTANCE_URL
  );
});

test('ignores non-string GitLab instance URL metadata values', () => {
  expect(getGitLabInstanceUrl(integrationWithMetadata({ gitlab_instance_url: 42 }))).toBe(
    DEFAULT_GITLAB_INSTANCE_URL
  );
  expect(
    getGitLabInstanceUrl(
      integrationWithMetadata({ gitlab_instance_url: { href: 'https://gitlab.example.com' } })
    )
  ).toBe(DEFAULT_GITLAB_INSTANCE_URL);
});
