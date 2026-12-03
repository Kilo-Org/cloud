import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// The page's JSX compiles to `React.createElement`, and Next supplies the binding its own build.
Object.assign(globalThis, { React });

jest.mock('@/lib/auth/guided-migration-config', () => ({
  ...jest.requireActual('@/lib/auth/guided-migration-config'),
  guidedMigrationEnvironment: () => 'development',
}));
jest.mock('@/lib/auth/guided-migration', () => ({
  getGuidedMigrationScreen: async () => ({ kind: 'previous' }),
}));
jest.mock('./actions', () => ({ ChooseMethodButton: () => null }));
jest.mock('./passkey-proof', () => ({ GuidedPasskeyProof: () => null }));
jest.mock('./guidance', () => ({
  Guidance: ({ children }: { children: ReactNode }) => createElement('main', null, children),
}));

const flow = '6f1c3a52-9d0b-4c7e-8a43-2b5d9e1f0a77';

async function previousStep(emailSignups: string) {
  jest.replaceProperty(process, 'env', { ...process.env, EMAIL_SIGNUPS_ENABLED: emailSignups });
  // Loaded after the mocks above are registered.
  const { default: MoveAccountPage } = await import('./page');
  return renderToStaticMarkup(await MoveAccountPage({ searchParams: Promise.resolve({ flow }) }));
}

afterEach(() => jest.restoreAllMocks());

test.each([
  ['true', true],
  ['false', false],
])(
  'with EMAIL_SIGNUPS_ENABLED=%s the previous-sign-in step offers a new account: %s',
  async (emailSignups, offered) => {
    const html = await previousStep(emailSignups);
    expect(html).toContain('Use previous sign-in');
    expect(html.includes('Create an account')).toBe(offered);
  }
);
