/* eslint-disable @typescript-eslint/no-require-imports -- The module isolation test requires the provider module after mocking its table. */
import { describe, expect, jest, test } from '@jest/globals';
import { AUTH_PROVIDER_IDS } from '@kilocode/app-shared/auth';
import { AUTH_PROVIDER_DISPLAY_NAMES } from '@kilocode/web-shared/lib/auth/constants';
import { OpenAILogo } from '@/components/auth/OpenAILogo';
import type * as ProviderMetadataModule from './provider-metadata';
import {
  AccountLinkingProviders,
  AllAuthMethodIds,
  AuthProviderIdSchema,
  LinkableAuthProviders,
  OAuthProviderIds,
  ProdNonSSOAuthProviders,
  getProviderById,
  isAccountLinkingProvider,
} from './provider-metadata';

describe('canonical provider ids', () => {
  test('validates and resolves metadata for every shared provider id', () => {
    for (const provider of AUTH_PROVIDER_IDS) {
      expect(AuthProviderIdSchema.parse(provider)).toBe(provider);
      expect(getProviderById(provider).id).toBe(provider);
    }
  });

  test('rejects provider ids outside the shared contract', () => {
    expect(AuthProviderIdSchema.safeParse('not-a-provider').success).toBe(false);
  });

  test('matches the canonical display-name table for every provider', () => {
    for (const provider of AUTH_PROVIDER_IDS) {
      expect(getProviderById(provider).name).toBe(AUTH_PROVIDER_DISPLAY_NAMES[provider]);
    }
  });

  test('derives every display name from the shared table', () => {
    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/auth/constants', () => ({
      AUTH_PROVIDER_DISPLAY_NAMES: Object.fromEntries(
        AUTH_PROVIDER_IDS.map(provider => [provider, `sentinel:${provider}`])
      ),
    }));
    try {
      const isolated = require('./provider-metadata') as typeof ProviderMetadataModule;
      for (const provider of AUTH_PROVIDER_IDS) {
        expect(isolated.getProviderById(provider).name).toBe(`sentinel:${provider}`);
      }
      expect(isolated.getProviderById('openai').signInLabel).toBe('Continue with sentinel:openai');
      expect(isolated.getProviderById('claude').signInLabel).toBe('Continue with sentinel:claude');
    } finally {
      jest.dontMock('@kilocode/web-shared/lib/auth/constants');
      jest.resetModules();
    }
  });
});

describe('Anaconda provider metadata', () => {
  test('defines Anaconda as a linkable OAuth sign-in method', () => {
    expect(AuthProviderIdSchema.parse('anaconda')).toBe('anaconda');
    expect(getProviderById('anaconda')).toMatchObject({
      id: 'anaconda',
      name: 'Anaconda',
    });
    expect(LinkableAuthProviders[0]?.id).toBe('anaconda');
    expect(OAuthProviderIds[0]).toBe('anaconda');
    expect(ProdNonSSOAuthProviders[0]).toBe('anaconda');
    expect(AllAuthMethodIds).toContain('anaconda');
  });
});

describe('account linking provider list', () => {
  test('offers Apple for linking through the pending completion bounce', () => {
    expect(OAuthProviderIds).toContain('apple');
    expect(ProdNonSSOAuthProviders).toContain('apple');
    expect(isAccountLinkingProvider('apple')).toBe(true);
    expect(AccountLinkingProviders.map(p => p.id)).toContain('apple');
  });

  test('offers every linkable provider for linking', () => {
    const offered = AccountLinkingProviders.map(p => p.id);
    for (const provider of LinkableAuthProviders) {
      expect(offered).toContain(provider.id);
      expect(isAccountLinkingProvider(provider.id)).toBe(true);
    }
  });
});

describe('OpenAI provider metadata', () => {
  test('defines ChatGPT as a linkable OAuth sign-in method', () => {
    expect(AuthProviderIdSchema.parse('openai')).toBe('openai');
    expect(getProviderById('openai')).toMatchObject({
      id: 'openai',
      name: 'ChatGPT',
      signInLabel: 'Continue with ChatGPT',
    });
    expect(OAuthProviderIds).toContain('openai');
    expect(ProdNonSSOAuthProviders).toContain('openai');
    expect(AllAuthMethodIds).toContain('openai');
  });

  test('uses the OpenAI logo for the ChatGPT sign-in icon', () => {
    expect((getProviderById('openai').icon as { type?: unknown }).type).toBe(OpenAILogo);
  });
});
