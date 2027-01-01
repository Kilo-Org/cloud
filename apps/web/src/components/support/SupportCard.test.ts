import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { INSTALL_URLS } from '@kilocode/app-shared/support';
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

jest.mock('@/components/auth/OpenInExtensionButton', () => ({
  OpenInExtensionButton: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('button', null, children),
}));

let SupportCard!: typeof SupportCardModule.SupportCard;

beforeAll(async () => {
  ({ SupportCard } = await import('./SupportCard'));
});

describe('SupportCard', () => {
  it('renders support and install options without any legacy API key section', () => {
    const markup = renderToStaticMarkup(createElement(SupportCard, {}));
    const text = markup.replace(/<[^>]+>/g, '');

    expect(text).toContain('Support');
    expect(text).toContain('Download Kilo Desktop');
    expect(markup).toContain(`href="${INSTALL_URLS.desktop}"`);
    expect(markup).toContain(`href="${INSTALL_URLS.jetbrains}"`);
    expect(markup).toContain(`href="${INSTALL_URLS.cli}"`);
    expect(markup).toContain(`href="${INSTALL_URLS.all}"`);
    expect(text).not.toContain('Legacy API key');
    expect(text).not.toContain('API Key');
    expect(text).not.toContain('Reset API Token');
  });
});
