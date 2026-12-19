/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest mocks must be registered before loading the component. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CHATGPT_ACCESS_FLAG } from '@kilocode/app-shared/feature-flags';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockUseFeatureFlagEnabled = jest.fn<(flag: string) => boolean | undefined>();

jest.mock('posthog-js/react', () => ({
  useFeatureFlagEnabled: (flag: string) => mockUseFeatureFlagEnabled(flag),
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    createElement('a', { href }, children),
}));

const { ChatGptConnectBanner } = require('./ChatGptConnectBanner') as {
  ChatGptConnectBanner: () => ReactElement | null;
};

describe('ChatGptConnectBanner', () => {
  beforeEach(() => {
    mockUseFeatureFlagEnabled.mockReset();
  });

  it('renders nothing when the ChatGPT access flag is off', () => {
    mockUseFeatureFlagEnabled.mockReturnValue(false);

    const html = renderToStaticMarkup(createElement(ChatGptConnectBanner));

    expect(mockUseFeatureFlagEnabled).toHaveBeenCalledWith(CHATGPT_ACCESS_FLAG);
    expect(html).toBe('');
  });

  it('renders nothing while the ChatGPT access flag is unresolved', () => {
    mockUseFeatureFlagEnabled.mockReturnValue(undefined);

    const html = renderToStaticMarkup(createElement(ChatGptConnectBanner));

    expect(mockUseFeatureFlagEnabled).toHaveBeenCalledWith(CHATGPT_ACCESS_FLAG);
    expect(html).toBe('');
  });

  it('renders the banner with the BYOK link when the ChatGPT access flag is enabled', () => {
    mockUseFeatureFlagEnabled.mockReturnValue(true);

    const html = renderToStaticMarkup(createElement(ChatGptConnectBanner));

    expect(mockUseFeatureFlagEnabled).toHaveBeenCalledWith(CHATGPT_ACCESS_FLAG);
    expect(html).toContain('Connect your own ChatGPT subscription');
    expect(html).toContain('href="/byok"');
  });
});
