import { afterEach, describe, expect, it, vi } from 'vitest';

import { AUTH_PROVIDER_IDS, type AuthProviderId } from '@kilocode/app-shared/auth';

import { i18n } from '@/i18n';
import { providerLabel } from '@/lib/auth/provider-label';

const PROTOTYPE_PROPERTY_NAMES = [
  'toString',
  'valueOf',
  'constructor',
  'hasOwnProperty',
  '__proto__',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
] as const;

const EXPECTED_GERMAN_LABELS = {
  anaconda: { key: 'profile.providerAnaconda', label: 'Anaconda' },
  apple: { key: 'profile.providerApple', label: 'Apple' },
  claude: { key: 'profile.providerClaude', label: 'Claude' },
  discord: { key: 'profile.providerDiscord', label: 'Discord' },
  email: { key: 'common.email', label: 'E-Mail' },
  'fake-login': { key: 'profile.providerTestAccount', label: 'Testkonto' },
  github: { key: 'common.github', label: 'GitHub' },
  gitlab: { key: 'common.gitlab', label: 'GitLab' },
  google: { key: 'profile.providerGoogle', label: 'Google' },
  linkedin: { key: 'profile.providerLinkedin', label: 'LinkedIn' },
  openai: { key: 'profile.providerChatgpt', label: 'ChatGPT' },
  passkey: { key: 'profile.passkeyDefaultName', label: 'Passkey' },
  workos: { key: 'profile.providerEnterpriseSso', label: 'Unternehmens-SSO' },
} as const satisfies Record<AuthProviderId, { key: string; label: string }>;

afterEach(async () => {
  vi.restoreAllMocks();
  await i18n.changeLanguage('en');
});

describe('providerLabel', () => {
  it.each(PROTOTYPE_PROPERTY_NAMES)(
    'returns inherited Object.prototype name %s unchanged without translating',
    provider => {
      const translate = vi.spyOn(i18n, 't');

      expect(providerLabel(provider)).toBe(provider);
      expect(translate).not.toHaveBeenCalled();
    }
  );

  it.each(['', 'unknown-provider', 'github-enterprise'])(
    'returns arbitrary unknown provider %s unchanged without translating',
    provider => {
      const translate = vi.spyOn(i18n, 't');

      expect(providerLabel(provider)).toBe(provider);
      expect(translate).not.toHaveBeenCalled();
    }
  );

  it('localizes every known provider id in the active language', async () => {
    await i18n.changeLanguage('de');
    const translate = vi.spyOn(i18n, 't');

    for (const provider of AUTH_PROVIDER_IDS) {
      expect(providerLabel(provider), provider).toBe(EXPECTED_GERMAN_LABELS[provider].label);
    }

    expect(translate.mock.calls).toEqual(
      AUTH_PROVIDER_IDS.map(provider => [EXPECTED_GERMAN_LABELS[provider].key])
    );
  });
});
