import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ComponentProps } from 'react';

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...props }: ComponentProps<'a'>) =>
    React.createElement('a', { href, ...props }, children),
}));

jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children, className }: ComponentProps<'div'>) =>
    React.createElement('div', { className }, children),
  AlertTitle: ({ children, className }: ComponentProps<'div'>) =>
    React.createElement('div', { className }, children),
  AlertDescription: ({ children, className }: ComponentProps<'div'>) =>
    React.createElement('div', { className }, children),
}));

type MockButtonProps = ComponentProps<'button'> & {
  variant?: string;
  size?: string;
  asChild?: boolean;
};

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    type,
    disabled,
    variant: _variant,
    size: _size,
    asChild: _asChild,
    ...props
  }: MockButtonProps) =>
    React.createElement(
      'button',
      { ...props, type: type ?? 'button', onClick, disabled },
      children
    ),
}));

import { CodeReviewActionRequiredAlert } from './CodeReviewActionRequiredAlert';

const baseState = {
  reason: 'gitlab_project_access_required' as const,
  detectedAt: '2026-01-01T00:00:00.000Z',
  lastSeenAt: '2026-01-01T00:00:00.000Z',
  lastErrorMessage: 'Code Reviewer was disabled.',
};

function renderAlert(
  props: Partial<ComponentProps<typeof CodeReviewActionRequiredAlert>> = {}
): string {
  return renderToStaticMarkup(
    React.createElement(CodeReviewActionRequiredAlert, {
      actionRequired: baseState,
      ...props,
    })
  );
}

describe('CodeReviewActionRequiredAlert', () => {
  it('renders the affected GitLab project copy and safe external settings link', () => {
    const projectUrl = 'https://gitlab.example.test/group/project/-/settings/access_tokens';
    const html = renderAlert({
      actionRequired: {
        ...baseState,
        projectPath: 'group/project',
        projectUrl,
      },
      organizationId: 'org-1',
      platform: 'gitlab',
    });

    expect(html).toContain('for project group/project.');
    expect(html).toContain('Update GitLab project settings');
    expect(html).not.toContain('Update GitLab integration');
    expect(html).toContain(`href="${projectUrl}"`);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('falls back to internal Code Reviewer settings for legacy states without project details', () => {
    const html = renderAlert({ organizationId: 'org-1' });

    expect(html).toContain('for this project.');
    expect(html).toContain('href="/organizations/org-1/code-reviews?platform=gitlab"');
    expect(html).not.toContain('target="_blank"');
    expect(html).not.toContain('/integrations/gitlab');
  });

  it('falls back safely when persisted project details are invalid', () => {
    const html = renderAlert({
      actionRequired: {
        ...baseState,
        projectPath: 'group/../project',
        projectUrl: 'javascript:alert(1)',
      },
    });

    expect(html).toContain('for this project.');
    expect(html).toContain('href="/code-reviews?platform=gitlab"');
    expect(html).not.toContain('javascript:');
  });

  it('keeps the compact layout and support mailto recovery actions', () => {
    const html = renderAlert({
      actionRequired: { ...baseState, reason: 'github_ip_allow_list' },
      compact: true,
    });

    expect(html).toContain('py-3');
    expect(html).toContain('href="mailto:');
    expect(html).toContain('Contact support');
    expect(html).not.toContain('target="_blank"');
  });

  it('keeps non-GitLab recovery actions as internal links and mailto actions', () => {
    const githubInstallHtml = renderAlert({
      actionRequired: { ...baseState, reason: 'github_installation_required' },
      organizationId: 'org-1',
    });
    expect(githubInstallHtml).toContain('href="/organizations/org-1/integrations/github"');
    expect(githubInstallHtml).not.toContain('target="_blank"');

    const byokHtml = renderAlert({
      actionRequired: { ...baseState, reason: 'byok_invalid_key' },
      organizationId: 'org-1',
    });
    expect(byokHtml).toContain('href="/organizations/org-1/byok"');
    expect(byokHtml).not.toContain('target="_blank"');
  });
});
