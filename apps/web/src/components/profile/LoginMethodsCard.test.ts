/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest node-environment mocks must be registered before loading the component. */
import { jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LoginMethodsCard as LoginMethodsCardComponent } from './LoginMethodsCard';

Object.assign(globalThis, { React });

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    user: {
      linkAuthProvider: {
        mutationOptions: (opts: unknown) => opts,
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useMutation: () => ({ mutateAsync: jest.fn() }),
}));

jest.mock('next-auth/react', () => ({
  signIn: jest.fn(),
}));

jest.mock('./SignInMethodCodeDialog', () => ({
  SignInMethodCodeDialog: () => null,
}));

const { LoginMethodsCard } = require('./LoginMethodsCard') as {
  LoginMethodsCard: typeof LoginMethodsCardComponent;
};

describe('LoginMethodsCard Claude option', () => {
  it.each([true, false])(
    'shows the Claude link button only when claudeSignInConfigured is %s',
    configured => {
      const html = renderToStaticMarkup(
        createElement(LoginMethodsCard, {
          primaryEmail: 'user@example.com',
          providers: [],
          onError: () => undefined,
          codeChallenge: null,
          onCodeChallengeChange: () => undefined,
          claudeSignInConfigured: configured,
        })
      );
      expect(html.includes('Link Claude Account')).toBe(configured);
      expect(html).toContain('Link Google Account');
    }
  );
});
