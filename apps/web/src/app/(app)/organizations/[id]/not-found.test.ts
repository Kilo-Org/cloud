jest.mock('next/link', () => {
  throw new Error('organization NotFound must render a native anchor instead of next/link');
});

const mockHeaders = jest.fn();

jest.mock('next/headers', () => ({
  headers: (...args: Parameters<typeof mockHeaders>) => mockHeaders(...args),
}));

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import OrganizationNotFound from './not-found';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const ORG_ID = '00000000-0000-4000-8000-000000000001';

describe('organization NotFound page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('links back to the organization for an org-scoped unknown route', async () => {
    mockHeaders.mockResolvedValue(
      new Headers({ 'x-pathname': `/organizations/${ORG_ID}/this-route-does-not-exist-xyz` })
    );

    const html = renderToStaticMarkup(await OrganizationNotFound());

    expect(html).toContain('404');
    expect(html).toContain('Page not found');
    expect(html).toMatch(
      new RegExp(`<a[^>]*href="/organizations/${ORG_ID}"[^>]*>Back to organization</a>`)
    );
  });

  it.each([
    { label: 'missing', headers: new Headers() },
    { label: 'a non-organization path', headers: new Headers({ 'x-pathname': '/profile' }) },
    {
      label: 'an invalid organization id',
      headers: new Headers({ 'x-pathname': '/organizations/not-a-uuid/unknown' }),
    },
  ])('falls back to the app root when x-pathname is $label', async ({ headers }) => {
    mockHeaders.mockResolvedValue(headers);

    const html = renderToStaticMarkup(await OrganizationNotFound());

    expect(html).toMatch(/<a[^>]*href="\/"[^>]*>Back to dashboard<\/a>/);
    expect(html).not.toContain('Back to organization');
  });
});
