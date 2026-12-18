import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SupportCardModule from './SupportCard';

// @swc/jest compiles the card's JSX for the classic runtime, which reads React from scope.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    href,
    children,
    ...props
  }: { href: string; children?: React.ReactNode } & Record<string, unknown>) =>
    React.createElement('a', { href, ...props }, children),
}));

jest.mock('next/image', () => ({
  __esModule: true,
  default: ({ src, alt }: { src: string; alt: string }) => React.createElement('img', { src, alt }),
}));

jest.mock('@/components/profile/ResetAPITokenDialog', () => ({
  ResetAPITokenDialog: () => React.createElement('button', null, 'Reset API Token'),
}));

jest.mock('@/components/auth/CopyTokenButton', () => ({
  CopyTokenButton: ({ kiloToken }: { kiloToken: string }) =>
    React.createElement('input', { 'aria-label': 'API key', value: kiloToken, readOnly: true }),
}));

jest.mock('@/components/auth/OpenInExtensionButton', () => ({
  OpenInExtensionButton: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('button', null, children),
}));

let SupportCard!: typeof SupportCardModule.SupportCard;

beforeAll(async () => {
  ({ SupportCard } = await import('./SupportCard'));
});

describe('SupportCard', () => {
  it('explains the legacy API key and links to Personal access tokens', () => {
    const markup = renderToStaticMarkup(
      createElement(SupportCard, { kiloToken: 'legacy-token', legacyApiKey: true })
    );
    const text = markup.replace(/<[^>]+>/g, '');

    expect(text).toContain('Legacy API key');
    expect(text).toContain('30-day compatibility JWT for older Kilo clients');
    expect(text).toContain('CLI, scripts, third-party tools, and new integrations');
    expect(text).toContain('Personal access tokens section');
    expect(markup).toContain('href="#personal-access-tokens"');
    const link = markup.match(/<a[^>]*href="#personal-access-tokens"[^>]*>([\s\S]*?)<\/a>/);
    expect(link?.[1]).toBe('create a Personal Access Token');
    expect(markup).toContain('Reset API Token');
  });

  it('keeps the plain API key label when legacyApiKey is not set', () => {
    const markup = renderToStaticMarkup(createElement(SupportCard, { kiloToken: 'api-token' }));
    const text = markup.replace(/<[^>]+>/g, '');

    expect(text).toContain('API Key');
    expect(text).not.toContain('Legacy API key');
    expect(text).not.toContain('30-day compatibility JWT');
    expect(markup).not.toContain('#personal-access-tokens');
  });

  it('omits the API key section entirely when kiloToken is absent', () => {
    const markup = renderToStaticMarkup(createElement(SupportCard, { legacyApiKey: true }));

    expect(markup).not.toContain('Legacy API key');
    expect(markup).not.toContain('Reset API Token');
    expect(markup).not.toContain('#personal-access-tokens');
  });
});
