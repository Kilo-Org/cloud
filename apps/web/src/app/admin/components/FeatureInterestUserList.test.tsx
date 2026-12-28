import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { FeatureSignupUser } from '@/routers/admin-feature-interest-router';
import type { FeatureInterestUserList as FeatureInterestUserListComponent } from './FeatureInterestUserList';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  Object.assign(globalThis as unknown as Record<string, unknown>, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement, window };
}

const dom = installDom();
const mockDownloadCsv = jest.fn<(content: string, filename: string) => void>();
const mockOnExportUsers = jest.fn<() => Promise<FeatureSignupUser[]>>();

jest.mock('@/lib/admin-csv', () => ({
  csvField: (value: string) => value,
  downloadCsv: mockDownloadCsv,
}));

jest.mock('@/components/ui/card', () => {
  const Container = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Card: Container,
    CardContent: Container,
    CardHeader: Container,
    CardTitle: Container,
  };
});

jest.mock('lucide-react', () => ({
  Download: () => null,
  HelpCircle: () => null,
}));

const pageUsers: FeatureSignupUser[] = [
  {
    email: 'page@example.test',
    name: 'Page User',
    company: null,
    role: null,
    signed_up_at: '2026-01-02T00:00:00Z',
  },
];

const allUsers: FeatureSignupUser[] = [
  ...pageUsers,
  {
    email: 'other@example.test',
    name: 'Other User',
    company: 'Other Co',
    role: 'Engineer',
    signed_up_at: '2026-01-01T00:00:00Z',
  },
];

describe('FeatureInterestUserList', () => {
  let List: typeof FeatureInterestUserListComponent;
  let root: Root;

  beforeEach(async () => {
    mockDownloadCsv.mockClear();
    mockOnExportUsers.mockReset();
    const { createRoot } = await import('react-dom/client');
    const { FeatureInterestUserList } = await import('./FeatureInterestUserList');
    List = FeatureInterestUserList;
    root = createRoot(dom.container);
    await act(async () => {
      root.render(
        createElement(List, {
          feature: 'Feature One',
          users: pageUsers,
          totalCount: allUsers.length,
          limit: 1,
          offset: 0,
          onOffsetChange: () => {},
          onExportUsers: mockOnExportUsers,
        })
      );
      await Promise.resolve();
    });
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('downloads every matching signup instead of only the current page', async () => {
    mockOnExportUsers.mockResolvedValue(allUsers);
    const csvButton = [...dom.container.querySelectorAll('button')].find(button =>
      button.textContent?.includes('CSV')
    );
    if (!csvButton) throw new Error('CSV button missing');

    await act(async () => {
      csvButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockOnExportUsers).toHaveBeenCalledTimes(1);
    expect(mockDownloadCsv).toHaveBeenCalledTimes(1);
    const [content = '', filename = ''] = mockDownloadCsv.mock.calls[0] ?? [];
    expect(filename).toBe('feature-one-signups.csv');
    expect(content).toContain('page@example.test');
    expect(content).toContain('other@example.test');
  });
});
