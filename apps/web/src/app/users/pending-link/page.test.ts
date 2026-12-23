import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// @swc/jest compiles JSX with the classic runtime, so the page's
// `React.createElement` calls need React on the global.
Object.assign(globalThis, { React });

jest.mock('@/components/auth/AuthPageLayout', () => ({
  AuthPageLayout: ({ children }: { children?: React.ReactNode }) => children,
}));

jest.mock('@/components/auth/PendingLinkForm', () => ({
  PendingLinkForm: jest.fn(() => null),
}));

jest.mock('@/lib/auth/pending-link-summary', () => ({
  loadPendingLinkClientSummary: jest.fn(),
}));

import { PendingLinkForm } from '@/components/auth/PendingLinkForm';
import { loadPendingLinkClientSummary } from '@/lib/auth/pending-link-summary';
import PendingLinkPage, { dynamic } from './page';

const mockLoadSummary = jest.mocked(loadPendingLinkClientSummary);
const mockForm = jest.mocked(PendingLinkForm);

const summary = {
  proven: false,
  provider: 'github',
  email: 'claimed@example.com',
  displayName: 'Claimed Name',
  kind: 'existing_account',
  emailCode: true,
  expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
} as const;

async function renderPage(searchParams: Record<string, string> = {}) {
  const element = await PendingLinkPage({ searchParams: Promise.resolve(searchParams) });
  renderToStaticMarkup(element);
  const call = mockForm.mock.calls.at(-1);
  if (!call) throw new Error('PendingLinkForm was not rendered');
  return call[0];
}

describe('PendingLinkPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('is dynamic and prefetches the summary into the form without a loading shell', async () => {
    expect(dynamic).toBe('force-dynamic');
    mockLoadSummary.mockResolvedValue(summary);

    const props = await renderPage({ error: 'SOME_ERROR', confirm: '1' });

    expect(mockLoadSummary).toHaveBeenCalledTimes(1);
    expect(props).toMatchObject({
      initialError: 'SOME_ERROR',
      confirm: true,
      initialView: { kind: 'ready', summary },
    });
  });

  it('passes expired when the loader finds no live pending link', async () => {
    mockLoadSummary.mockResolvedValue(null);

    const props = await renderPage();

    expect(props.initialView).toEqual({ kind: 'expired' });
  });

  it('passes load-error when the server lookup throws', async () => {
    mockLoadSummary.mockRejectedValue(new Error('database unavailable'));

    const props = await renderPage();

    expect(props.initialView).toEqual({ kind: 'load-error' });
  });
});
