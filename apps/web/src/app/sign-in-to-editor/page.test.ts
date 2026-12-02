import React from 'react';
import getSignInCallbackUrl, { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';

const mockGetUserForCredentialIssuance = jest.fn();
const mockGenerateApiToken = jest.fn();
const mockRedirect = jest.fn();
const mockGetExtensionUrl = jest.fn();
const mockManualSetupSteps = jest.fn(() => null);
const mockOpenIdeAutomatically = jest.fn(() => null);
const mockOpenCodeEditor = jest.fn(() => null);

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuanceOrRedirect: mockGetUserForCredentialIssuance,
}));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateApiToken: mockGenerateApiToken,
  TOKEN_EXPIRY: { thirtyDays: 2_592_000 },
}));
jest.mock('next/navigation', () => ({ redirect: mockRedirect }));
jest.mock('next/headers', () => ({ cookies: jest.fn() }));
jest.mock('@/components/auth/getExtensionUrl', () => ({ getExtensionUrl: mockGetExtensionUrl }));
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

describe('RedirectPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetExtensionUrl.mockReturnValue({
      extensionUrl: 'kilo://open',
      ideName: 'VS Code',
      urlScheme: 'kilo',
      logoSrc: '/vscode.svg',
      editor: { source: 'vscode', scheme: 'vscode' },
    });
    mockGenerateApiToken.mockResolvedValue('minted-token');
  });

  it('does not issue an API token when the session credential guard redirects', async () => {
    mockGetUserForCredentialIssuance.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: RedirectPage } = await import('./page');

    await expect(RedirectPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'NEXT_REDIRECT'
    );
    expect(mockGetUserForCredentialIssuance).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=/sign-in-to-editor'
    );
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('redirects unverified users before issuing an API token', async () => {
    mockGetUserForCredentialIssuance.mockResolvedValue({ has_validation_stytch: null });
    mockRedirect.mockImplementation(() => {
      throw new Error('NEXT_REDIRECT');
    });
    const { default: RedirectPage } = await import('./page');

    await expect(RedirectPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'NEXT_REDIRECT'
    );
    expect(mockRedirect).toHaveBeenCalledWith('/account-verification');
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('preserves the web manual setup flow', async () => {
    mockGetExtensionUrl.mockReturnValue({
      extensionUrl: 'https://app.kilo.ai',
      ideName: 'Web',
      urlScheme: 'web',
      logoSrc: undefined,
      editor: { source: 'web', scheme: 'web' },
    });
    mockGetUserForCredentialIssuance.mockResolvedValue({ has_validation_stytch: true });
    const { default: RedirectPage } = await import('./page');

    const page = await RedirectPage({ searchParams: Promise.resolve({}) });

    expect(mockGenerateApiToken).toHaveBeenCalledTimes(1);
    expect(mockGenerateApiToken).toHaveBeenCalledWith({ has_validation_stytch: true }, undefined, {
      expiresIn: 2_592_000,
    });
    expect(findElementProps(page, mockManualSetupSteps)).toMatchObject({
      kiloToken: 'minted-token',
    });
    expect(findElementProps(page, mockOpenIdeAutomatically)).toBeNull();
  });

  it('preserves editor selection props for native IDEs', async () => {
    mockGetUserForCredentialIssuance.mockResolvedValue({ has_validation_stytch: true });
    const { default: RedirectPage } = await import('./page');

    const page = await RedirectPage({ searchParams: Promise.resolve({}) });

    expect(findElementProps(page, mockOpenIdeAutomatically)).toMatchObject({
      url: 'kilo://open?token=minted-token',
      ideName: 'VS Code',
      logoSrc: '/vscode.svg',
      kiloToken: 'minted-token',
    });
  });
});

describe('RedirectPage with EDITOR_DEEPLINK_TOKEN_ISSUER=uts', () => {
  beforeEach(() => {
    process.env.EDITOR_DEEPLINK_TOKEN_ISSUER = 'uts';
    jest.clearAllMocks();
    mockGetExtensionUrl.mockReturnValue({
      extensionUrl: 'kilo://open',
      ideName: 'VS Code',
      urlScheme: 'kilo',
      logoSrc: '/vscode.svg',
      editor: { source: 'vscode', scheme: 'vscode' },
    });
    mockGenerateApiToken.mockResolvedValue('minted-token');
  });

  afterEach(() => {
    delete process.env.EDITOR_DEEPLINK_TOKEN_ISSUER;
  });

  it('hands the editor an enrollment marker and mints no key', async () => {
    mockGetUserForCredentialIssuance.mockResolvedValue({ has_validation_stytch: true });
    const { default: RedirectPage } = await import('./page');

    const page = await RedirectPage({ searchParams: Promise.resolve({}) });
    const props = findElementProps(page, mockOpenIdeAutomatically);

    expect(mockGenerateApiToken).not.toHaveBeenCalled();
    expect(props).toMatchObject({
      url: 'kilo://open?handoff=ide-enrollment',
      ideName: 'VS Code',
      logoSrc: '/vscode.svg',
    });
    expect(props?.kiloToken).toBeUndefined();
    const url = String(props?.url);
    expect(url).not.toContain('token=');
    expect(url).not.toContain('eyJ');
    expect(url).not.toContain('access_token');
    expect(findElementProps(page, mockManualSetupSteps)).toBeNull();
  });

  it('keeps the manual web page key for the existing cohort', async () => {
    mockGetExtensionUrl.mockReturnValue({
      extensionUrl: 'https://app.kilo.ai',
      ideName: 'Web',
      urlScheme: 'web',
      logoSrc: undefined,
      editor: { source: 'web', scheme: 'web' },
    });
    mockGetUserForCredentialIssuance.mockResolvedValue({ has_validation_stytch: true });
    const { default: RedirectPage } = await import('./page');

    const page = await RedirectPage({ searchParams: Promise.resolve({}) });

    expect(mockGenerateApiToken).toHaveBeenCalledWith({ has_validation_stytch: true }, undefined, {
      expiresIn: 2_592_000,
    });
    expect(findElementProps(page, mockManualSetupSteps)).toMatchObject({
      kiloToken: 'minted-token',
    });
    expect(findElementProps(page, mockOpenIdeAutomatically)).toBeNull();
  });

  it('does not mint a key when the session guard redirects', async () => {
    mockGetUserForCredentialIssuance.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: RedirectPage } = await import('./page');

    await expect(RedirectPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'NEXT_REDIRECT'
    );
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('keeps the editor selection through sign-in and verification', async () => {
    mockGetUserForCredentialIssuance.mockRejectedValue(new Error('NEXT_REDIRECT'));
    mockGetExtensionUrl.mockReturnValue({
      extensionUrl: 'vscode://kilocode.kilo-code/kilocode/profile',
      ideName: 'VS Code',
      urlScheme: 'vscode',
      logoSrc: '/logos/vscode.svg',
      editor: { source: 'vscode', scheme: 'vscode' },
    });
    const { default: RedirectPage } = await import('./page');

    await expect(
      RedirectPage({ searchParams: Promise.resolve({ source: 'vscode', path: 'profile' }) })
    ).rejects.toThrow('NEXT_REDIRECT');

    const signInPath = mockGetUserForCredentialIssuance.mock.calls[0][0] as string;
    expect(signInPath).toBe(
      `/users/sign_in?callbackPath=${encodeURIComponent(
        '/sign-in-to-editor?source=vscode&path=profile'
      )}`
    );

    // The sign-in -> after-sign-in -> account-verification chain preserves the
    // same callback because both hops validate it with isValidCallbackPath.
    const callbackPath = new URLSearchParams(signInPath.split('?')[1]).get('callbackPath');
    expect(callbackPath).toBe('/sign-in-to-editor?source=vscode&path=profile');
    expect(isValidCallbackPath(callbackPath!)).toBe(true);
    expect(getSignInCallbackUrl({ callbackPath: callbackPath! })).toBe(
      `/users/after-sign-in?callbackPath=${encodeURIComponent(callbackPath!)}`
    );
  });

  it('returns to the keyless editor page with the selection after verification', async () => {
    mockGetUserForCredentialIssuance.mockResolvedValue({ has_validation_stytch: null });
    mockRedirect.mockImplementation(() => {
      throw new Error('NEXT_REDIRECT');
    });
    mockGetExtensionUrl.mockReturnValue({
      extensionUrl: 'cursor://kilocode.kilo-code/kilocode/profile',
      ideName: 'Cursor',
      urlScheme: 'cursor',
      logoSrc: '/logos/cursor.svg',
      editor: { source: 'cursor', scheme: 'cursor' },
    });
    const { default: RedirectPage } = await import('./page');

    await expect(
      RedirectPage({ searchParams: Promise.resolve({ source: 'cursor', path: 'profile' }) })
    ).rejects.toThrow('NEXT_REDIRECT');

    expect(mockRedirect).toHaveBeenCalledWith(
      `/account-verification?callbackPath=${encodeURIComponent(
        '/sign-in-to-editor?source=cursor&path=profile'
      )}`
    );
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('shows keyless instructions for JetBrains instead of a marker launch', async () => {
    mockGetUserForCredentialIssuance.mockResolvedValue({ has_validation_stytch: true });
    mockGetExtensionUrl.mockReturnValue({
      extensionUrl: 'jetbrains://idea/ai.kilocode.jetbrains.auth',
      ideName: 'IntelliJ IDEA',
      urlScheme: 'jetbrains',
      logoSrc: '/logos/idea.svg',
      editor: { source: 'idea', scheme: 'jetbrains' },
    });
    const { default: RedirectPage } = await import('./page');

    const page = await RedirectPage({ searchParams: Promise.resolve({ source: 'idea' }) });
    const manual = findElementProps(page, mockManualSetupSteps);

    expect(mockGenerateApiToken).not.toHaveBeenCalled();
    expect(findElementProps(page, mockOpenCodeEditor)).toBeNull();
    expect(findElementProps(page, mockOpenIdeAutomatically)).toBeNull();
    expect(manual).toMatchObject({ ideDescription: 'IntelliJ IDEA' });
    expect(manual?.kiloToken).toBeUndefined();
  });
});
