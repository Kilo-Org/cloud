import React from 'react';
import { describe, expect, it } from '@jest/globals';
import { renderToStaticMarkup } from 'react-dom/server';

import { CloudForkCliHint } from './CloudForkCliHint';

Object.assign(globalThis, { React });

function renderHint(organizationId?: string): string {
  return renderToStaticMarkup(React.createElement(CloudForkCliHint, { organizationId }));
}

describe('CloudForkCliHint', () => {
  it('directs personal-session users to sign in with the same Kilo account', () => {
    const html = renderHint();
    expect(html).toContain('Sign in to the same Kilo account in the CLI with');
    expect(html).toContain('kilo auth login');
    expect(html).not.toContain('access to the organization');
  });

  it('also requires access to the organization for organization sessions', () => {
    const html = renderHint('org-1');
    expect(html).toContain('Sign in to the same Kilo account in the CLI with');
    expect(html).toContain('kilo auth login');
    expect(html).toContain('access to the organization');
  });
});
