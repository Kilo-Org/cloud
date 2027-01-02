import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SupportCardModule from './SupportCard';

// @swc/jest compiles the card's JSX for the classic runtime, which reads React from scope.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@kilocode/app-shared/support', () => ({
  SUPPORT_EMAIL: 'support-sentinel@example.com',
  SUPPORT_INSTALL_URL: 'https://support-sentinel.example/install',
  SUPPORT_DESKTOP_INSTALL_URL: 'https://support-sentinel.example/desktop',
  SUPPORT_JETBRAINS_INSTALL_URL: 'https://support-sentinel.example/jetbrains',
  SUPPORT_CLI_INSTALL_URL: 'https://support-sentinel.example/cli',
}));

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
    expect(text).not.toContain('Legacy API key');
    expect(text).not.toContain('API Key');
    expect(text).not.toContain('Reset API Token');
  });

  it('uses the shared install URL constants for every install link', () => {
    const markup = renderToStaticMarkup(createElement(SupportCard, {}));

    expect(markup).toContain('href="https://support-sentinel.example/desktop"');
    expect(markup).toContain('href="https://support-sentinel.example/jetbrains"');
    expect(markup).toContain('href="https://support-sentinel.example/cli"');
    expect(markup).toContain('href="https://support-sentinel.example/install"');
    expect(markup).not.toContain('https://kilo.ai/install');
    expect(markup).not.toContain('https://plugins.jetbrains.com/plugin/28350-kilo-code');
  });
});
