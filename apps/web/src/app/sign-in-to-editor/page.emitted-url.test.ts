import React from 'react';

const mockGetUserForCredentialIssuance = jest.fn();
const mockRedirect = jest.fn();
const mockManualSetupSteps = jest.fn(() => null);
const mockOpenIdeAutomatically = jest.fn(() => null);
const mockOpenCodeEditor = jest.fn(() => null);

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuanceOrRedirect: mockGetUserForCredentialIssuance,
}));
jest.mock('next/navigation', () => ({ redirect: mockRedirect }));
jest.mock('next/headers', () => ({ cookies: jest.fn() }));
jest.mock('@/components/auth/OpenCodeEditor', () => ({ OpenCodeEditor: mockOpenCodeEditor }));
jest.mock('@/components/auth/DelayedLinks', () => ({ DelayedLinks: () => null }));
jest.mock('@/components/KiloCardLayout', () => ({
  KiloCardLayout: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/auth/ManualSetupSteps', () => ({ ManualSetupSteps: mockManualSetupSteps }));
jest.mock('@/components/auth/OpenIdeAutomatically', () => ({
  OpenIdeAutomatically: mockOpenIdeAutomatically,
}));

function findElementProps(
  element: React.ReactNode,
  component: React.ElementType
): Record<string, unknown> | null {
  if (!React.isValidElement(element)) return null;
  const props = element.props as { children?: React.ReactNode };
  if (element.type === component) return props;

  for (const child of React.Children.toArray(props.children)) {
    const childProps = findElementProps(child, component);
    if (childProps) return childProps;
  }

  return null;
}

describe('RedirectPage emitted URLs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserForCredentialIssuance.mockResolvedValue({ has_validation_stytch: true });
  });

  it('emits the real editor URL with the enrollment marker and the profile path', async () => {
    const { default: RedirectPage } = await import('./page');

    const page = await RedirectPage({
      searchParams: Promise.resolve({ source: 'vscode', path: 'profile' }),
    });

    expect(findElementProps(page, mockOpenIdeAutomatically)).toMatchObject({
      url: 'vscode://kilocode.kilo-code/kilocode/profile?handoff=ide-enrollment',
    });
    expect(findElementProps(page, mockOpenCodeEditor)).toMatchObject({
      url: 'vscode://kilocode.kilo-code/kilocode/profile?handoff=ide-enrollment',
    });
  });

  it('emits the root editor URL when no path was requested', async () => {
    const { default: RedirectPage } = await import('./page');

    const page = await RedirectPage({ searchParams: Promise.resolve({ source: 'cursor' }) });

    expect(findElementProps(page, mockOpenIdeAutomatically)).toMatchObject({
      url: 'cursor://kilocode.kilo-code/kilocode?handoff=ide-enrollment',
    });
  });

  it('falls back to the root marker for a suffix the client does not route', async () => {
    const { default: RedirectPage } = await import('./page');

    const page = await RedirectPage({
      searchParams: Promise.resolve({ source: 'vscode', path: 'settings' }),
    });

    expect(findElementProps(page, mockOpenIdeAutomatically)).toMatchObject({
      url: 'vscode://kilocode.kilo-code/kilocode?handoff=ide-enrollment',
    });
  });

  it('renders keyless JetBrains instructions with the real editor entry', async () => {
    const { default: RedirectPage } = await import('./page');

    const page = await RedirectPage({ searchParams: Promise.resolve({ source: 'idea' }) });

    expect(findElementProps(page, mockOpenCodeEditor)).toBeNull();
    expect(findElementProps(page, mockOpenIdeAutomatically)).toBeNull();
    expect(findElementProps(page, mockManualSetupSteps)).toMatchObject({
      ideDescription: 'IntelliJ IDEA',
    });
  });
});
