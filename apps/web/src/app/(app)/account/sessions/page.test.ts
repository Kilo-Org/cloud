import React from 'react';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockGetUserFromAuthOrRedirect = jest.fn<(redirectUrl?: string) => Promise<{ id: string }>>();
const mockSessionsPageContent = jest.fn(() => null);
const mockHeaders = jest.fn();

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/headers', () => ({ headers: mockHeaders }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: mockGetUserFromAuthOrRedirect,
}));
jest.mock('@/components/PageLayout', () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('./SessionsPageContent', () => ({
  SessionsPageContent: mockSessionsPageContent,
}));

type PageElementProps = { children?: React.ReactNode; className?: string };
type PageElement = React.ReactElement<PageElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

const CHROME_MACOS =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

async function loadPage() {
  return (await import('./page')).default;
}

describe('SessionsPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuthOrRedirect.mockResolvedValue({ id: 'user-1' });
    mockHeaders.mockResolvedValue(new Headers({ 'user-agent': CHROME_MACOS }) as never);
  });

  it('redirects signed-out visitors and labels this browser on the server', async () => {
    const SessionsPage = await loadPage();

    const page = await SessionsPage();
    const content = collectElements(page).find(element => element.type === mockSessionsPageContent);

    expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledWith('/users/sign_in');
    expect(content?.props).toEqual({
      currentBrowserLabel: 'Chrome on macOS',
      currentUserId: 'user-1',
    });
  });

  it('renders without a browser label when the user agent names none', async () => {
    mockHeaders.mockResolvedValue(new Headers() as never);
    const SessionsPage = await loadPage();

    const page = await SessionsPage();
    const content = collectElements(page).find(element => element.type === mockSessionsPageContent);

    expect(content?.props).toEqual({ currentBrowserLabel: null, currentUserId: 'user-1' });
  });
});
