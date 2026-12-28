/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest mocks must be registered before loading the page. */
// The web Jest config matches `*.test.ts`, so the page is rendered through
// `createElement` and the module mocks below must be registered before it loads.
import { describe, expect, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@/components/PageLayout', () => ({
  PageLayout: ({ title, children }: { title: React.ReactNode; children: React.ReactNode }) =>
    createElement('div', { 'data-page-title': title }, children),
}));

jest.mock('@/components/organizations/byok/BYOKKeysManager', () => ({
  BYOKKeysManager: () => createElement('div', { 'data-testid': 'byok-keys-manager' }),
}));

jest.mock('@/components/organizations/byok/OpenAiChatGptCard', () => ({
  OpenAiChatGptCard: () => createElement('div', { 'data-testid': 'openai-chatgpt-card' }),
}));

jest.mock('@/components/organizations/byok/ClaudeBillingCard', () => ({
  ClaudeBillingCard: () => createElement('div', { 'data-testid': 'claude-billing-card' }),
}));

jest.mock('@/components/organizations/byok/ByokKiloCreditsFallbackCard', () => ({
  ByokKiloCreditsFallbackCard: () =>
    createElement('div', { 'data-testid': 'kilocredits-fallback-card' }),
}));

jest.mock('@/components/organizations/byok/ByokPropagationNote', () => ({
  ByokPropagationNote: () =>
    createElement('p', { 'data-testid': 'propagation-note' }, 'Propagation note'),
}));

const { PersonalBYOKPageClient } = require('./PersonalBYOKPageClient') as {
  PersonalBYOKPageClient: () => React.ReactElement;
};

function renderPage() {
  const html = renderToStaticMarkup(createElement(PersonalBYOKPageClient));
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return { html, document };
}

describe('PersonalBYOKPageClient', () => {
  it('keeps the page title on PageLayout and constrains the content to a max-w-4xl column', () => {
    const { document } = renderPage();
    expect(document.querySelector('[data-page-title="Bring Your Own Key"]')).not.toBeNull();
    expect(document.querySelector('h1')?.textContent).toBe('Bring Your Own Key');

    const container = document.querySelector('.max-w-4xl');
    expect(container).not.toBeNull();
    expect(container?.querySelector('[data-testid="byok-keys-manager"]')).not.toBeNull();
    expect(container?.querySelector('[data-testid="openai-chatgpt-card"]')).not.toBeNull();
    expect(container?.querySelector('[data-testid="claude-billing-card"]')).not.toBeNull();
    expect(container?.querySelector('[data-testid="kilocredits-fallback-card"]')).not.toBeNull();
  });

  it('places API key management above the direct connections and fallback sections', () => {
    const { html } = renderPage();
    const managerIndex = html.indexOf('data-testid="byok-keys-manager"');
    const directHeadingIndex = html.indexOf('>Direct connections<');
    const openAiIndex = html.indexOf('data-testid="openai-chatgpt-card"');
    const claudeIndex = html.indexOf('data-testid="claude-billing-card"');
    const fallbackHeadingIndex = html.indexOf('>Fallback behavior<');
    const fallbackCardIndex = html.indexOf('data-testid="kilocredits-fallback-card"');

    expect(managerIndex).toBeGreaterThan(-1);
    expect(managerIndex).toBeLessThan(directHeadingIndex);
    expect(directHeadingIndex).toBeLessThan(openAiIndex);
    expect(openAiIndex).toBeLessThan(claudeIndex);
    expect(claudeIndex).toBeLessThan(fallbackHeadingIndex);
    expect(fallbackHeadingIndex).toBeLessThan(fallbackCardIndex);
  });

  it('groups both provider connections in one panel separate from fallback settings', () => {
    const { document } = renderPage();
    const directHeading = [...document.querySelectorAll('h2')].find(
      heading => heading.textContent === 'Direct connections'
    );
    const section = directHeading?.closest('section');
    const panel = section?.querySelector('[data-testid="openai-chatgpt-card"]')?.parentElement;
    expect(panel).toBeTruthy();
    expect(panel).not.toBe(section);
    expect(section?.querySelector('[data-testid="claude-billing-card"]')?.parentElement).toBe(
      panel
    );
    expect(section?.querySelector('[data-testid="kilocredits-fallback-card"]')).toBeNull();

    const fallbackHeading = [...document.querySelectorAll('h2')].find(
      heading => heading.textContent === 'Fallback behavior'
    );
    expect(
      fallbackHeading
        ?.closest('section')
        ?.querySelector('[data-testid="kilocredits-fallback-card"]')
    ).not.toBeNull();
  });

  it('renders the propagation note in the page header', () => {
    const { document } = renderPage();
    const header = document.querySelector('header');
    expect(header?.querySelector('[data-testid="propagation-note"]')).not.toBeNull();
  });
});
