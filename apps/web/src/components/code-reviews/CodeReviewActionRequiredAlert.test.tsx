import React, { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CodeReviewActionRequiredAlert } from './CodeReviewActionRequiredAlert';
import type { CodeReviewActionRequiredState } from '@/lib/code-reviews/action-required-shared';

jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: ComponentProps<'a'>) => createElement('a', props),
}));

Object.assign(globalThis, { React });

function makeState(
  overrides: Partial<CodeReviewActionRequiredState> = {}
): CodeReviewActionRequiredState {
  return {
    reason: 'gitlab_project_access_required',
    detectedAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    lastErrorMessage: 'Code Reviewer was disabled.',
    ...overrides,
  };
}

describe('CodeReviewActionRequiredAlert', () => {
  it('keeps the generic description and support recovery for legacy states without project details', () => {
    const html = renderToStaticMarkup(
      <CodeReviewActionRequiredAlert actionRequired={makeState()} organizationId="org-1" />
    );

    expect(html).toContain('Project Access Token for this project');
    expect(html).toContain('Contact support');
    expect(html).toMatch(/href="mailto:/);
    expect(html).not.toContain('/integrations/gitlab');
  });

  it('names the affected project and opens its access token settings in a new tab', () => {
    const html = renderToStaticMarkup(
      <CodeReviewActionRequiredAlert
        actionRequired={makeState({
          projectFullName: 'group/project',
          projectUrl: 'https://gitlab.example.com/group/project',
        })}
        organizationId="org-1"
      />
    );

    expect(html).toContain('Project Access Token for group/project.');
    expect(html).toContain('Open project access token settings');
    expect(html).toContain(
      'href="https://gitlab.example.com/group/project/-/settings/access_tokens"'
    );
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain('/integrations/gitlab');
  });

  it('falls back to support contact when a persisted project URL is not http(s)', () => {
    const html = renderToStaticMarkup(
      <CodeReviewActionRequiredAlert
        actionRequired={makeState({
          projectFullName: 'group/project',
          projectUrl: 'javascript:alert(1)',
        })}
      />
    );

    expect(html).toContain('Project Access Token for group/project.');
    expect(html).toContain('Contact support');
    expect(html).toMatch(/href="mailto:/);
    expect(html).not.toContain('javascript:');
  });

  it('leaves other action-required reasons on their existing recovery flow', () => {
    const html = renderToStaticMarkup(
      <CodeReviewActionRequiredAlert
        actionRequired={makeState({ reason: 'github_installation_required' })}
        organizationId="org-1"
      />
    );

    expect(html).toContain('Update GitHub App');
    expect(html).toContain('/organizations/org-1/integrations/github');
  });
});
