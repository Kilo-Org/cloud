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

type LinkMutationOptions = {
  onSuccess: (
    data: { success: true; redirectUrl?: string },
    variables: { provider: string; callbackPath?: string }
  ) => void;
};
const mockUseMutation = jest.fn((_options: LinkMutationOptions) => ({ mutateAsync: jest.fn() }));

jest.mock('@tanstack/react-query', () => ({
  useMutation: (options: LinkMutationOptions) => mockUseMutation(options),
}));

jest.mock('./SignInMethodCodeDialog', () => ({
  SignInMethodCodeDialog: () => null,
}));

const { LoginMethodsCard } = require('./LoginMethodsCard') as {
  LoginMethodsCard: typeof LoginMethodsCardComponent;
};

function renderCard(
  callbackPath?: string,
  onError: (error: string) => void = () => undefined
): LinkMutationOptions {
  mockUseMutation.mockClear();
  renderToStaticMarkup(
    createElement(LoginMethodsCard, {
      primaryEmail: 'user@example.com',
      providers: [],
      onError,
      codeChallenge: null,
      onCodeChallengeChange: () => undefined,
      ...(callbackPath === undefined ? {} : { callbackPath }),
    })
  );
  const options = mockUseMutation.mock.calls.at(-1)?.[0];
  if (options === undefined) throw new Error('the card registered no link mutation');
  return options;
}

describe('LoginMethodsCard link start', () => {
  const assign = jest.fn();
  beforeEach(() => {
    assign.mockReset();
    Object.assign(globalThis, { window: { location: { assign } } });
  });
  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'window');
  });

  it('follows the issuer link start a UTS session answers', () => {
    const url = 'https://issuer.example.test/signin/oauth/github/start?intent=link&handoff=x';
    renderCard().onSuccess({ success: true, redirectUrl: url }, { provider: 'github' });
    expect(assign).toHaveBeenCalledWith(url);
  });

  it('reports LINKING-FAILED when no redirect comes back', () => {
    const onError = jest.fn();
    renderCard('/app-shell/connected-accounts', onError).onSuccess(
      { success: true },
      { provider: 'github' }
    );
    expect(assign).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith('LINKING-FAILED');
  });
});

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
