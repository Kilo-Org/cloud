import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const mockCachedUserOrRedirect = jest.fn<() => Promise<unknown>>();
const mockUncachedUserOrRedirect = jest.fn<() => Promise<unknown>>();

jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockCachedUserOrRedirect,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: mockUncachedUserOrRedirect,
}));

async function loadLayout() {
  return (await import('./layout')).default;
}

describe('BYOKLayout', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCachedUserOrRedirect.mockResolvedValue({ auth: {}, user: { id: 'user-1' } });
    mockUncachedUserOrRedirect.mockResolvedValue({ id: 'user-1' });
  });

  it('resolves auth only through the request-cached server component helper', async () => {
    const BYOKLayout = await loadLayout();

    await BYOKLayout({ children: React.createElement('div', { 'data-testid': 'child' }, 'child') });

    expect(mockCachedUserOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockCachedUserOrRedirect).toHaveBeenCalledWith();
    expect(mockUncachedUserOrRedirect).not.toHaveBeenCalled();
  });

  it('renders its children after auth succeeds', async () => {
    const BYOKLayout = await loadLayout();
    let resolveAuth: (value: unknown) => void = () => {};
    mockCachedUserOrRedirect.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveAuth = resolve;
        })
    );

    const rendered = BYOKLayout({
      children: React.createElement('span', { 'data-testid': 'child' }, 'allowed'),
    });
    let settled = false;
    void rendered.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveAuth({ auth: {}, user: { id: 'user-1' } });
    const element = await rendered;

    expect(settled).toBe(true);
    expect(renderToStaticMarkup(element)).toContain('data-testid="child"');
    expect(renderToStaticMarkup(element)).toContain('allowed');
  });

  it('does not render children when auth refuses the request', async () => {
    const BYOKLayout = await loadLayout();
    const refusal = new Error('NEXT_REDIRECT');
    mockCachedUserOrRedirect.mockRejectedValueOnce(refusal);

    await expect(
      BYOKLayout({ children: React.createElement('span', null, 'hidden') })
    ).rejects.toBe(refusal);
    expect(mockUncachedUserOrRedirect).not.toHaveBeenCalled();
  });
});
