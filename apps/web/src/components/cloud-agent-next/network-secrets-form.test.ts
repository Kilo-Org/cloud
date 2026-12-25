import { describe, expect, it } from '@jest/globals';
import {
  emptyNetworkSecretForm,
  hasPendingNetworkSecret,
  buildNetworkSecretChanges,
  validateNetworkSecretForm,
} from './network-secrets-form';

describe('network secret form state', () => {
  it('blocks an outer save for every unsubmitted form field', () => {
    expect(hasPendingNetworkSecret(emptyNetworkSecretForm)).toBe(false);
    expect(hasPendingNetworkSecret({ ...emptyNetworkSecretForm, key: 'NPM_TOKEN' })).toBe(true);
    expect(hasPendingNetworkSecret({ ...emptyNetworkSecretForm, secret: 'synthetic-value' })).toBe(
      true
    );
    expect(hasPendingNetworkSecret({ ...emptyNetworkSecretForm, domains: 'example.com' })).toBe(
      true
    );
    expect(hasPendingNetworkSecret({ ...emptyNetworkSecretForm, replacing: true })).toBe(true);
  });
  it('keeps a saved value unchanged until an explicit replacement or deletion', () => {
    const saved = [
      {
        key: 'NPM_TOKEN',
        allowedHosts: ['npm.pkg.github.com'],
        locations: ['header'] as ['header'],
      },
    ];
    expect(buildNetworkSecretChanges(saved, saved)).toEqual([]);
    expect(buildNetworkSecretChanges(saved, [])).toEqual([{ key: 'NPM_TOKEN', delete: true }]);
  });
  it('reports clear validation errors for the first invalid field in form order', () => {
    expect(validateNetworkSecretForm(emptyNetworkSecretForm)).toEqual({
      ok: false,
      message: 'Variable name is required.',
    });
    expect(validateNetworkSecretForm({ ...emptyNetworkSecretForm, key: 'NPM_TOKEN' })).toEqual({
      ok: false,
      message: 'Value is required.',
    });
    expect(
      validateNetworkSecretForm({ ...emptyNetworkSecretForm, key: 'NPM_TOKEN', secret: 'secret' })
    ).toEqual({
      ok: false,
      message: 'Enter at least one allowed domain.',
    });
  });
  it('replaces generic schema constraints with field-specific guidance', () => {
    const valid = { key: 'NPM_TOKEN', secret: 'secret', domains: 'example.com' };
    expect(
      validateNetworkSecretForm({ ...emptyNetworkSecretForm, ...valid, key: 'bad-name' })
    ).toEqual({
      ok: false,
      message: 'Use letters, numbers, and underscores, starting with a letter or underscore.',
    });
    expect(
      validateNetworkSecretForm({ ...emptyNetworkSecretForm, ...valid, key: `A${'A'.repeat(128)}` })
    ).toEqual({
      ok: false,
      message: 'Variable name must be 128 characters or fewer.',
    });
    expect(
      validateNetworkSecretForm({ ...emptyNetworkSecretForm, ...valid, secret: 'x'.repeat(8193) })
    ).toEqual({
      ok: false,
      message: 'Value must be 8192 characters or fewer.',
    });
    expect(
      validateNetworkSecretForm({
        ...emptyNetworkSecretForm,
        ...valid,
        domains: Array.from({ length: 11 }, (_, index) => `host${index}.example.com`).join(','),
      })
    ).toEqual({
      ok: false,
      message: 'Enter at most 10 allowed domains.',
    });
    expect(
      validateNetworkSecretForm({
        ...emptyNetworkSecretForm,
        ...valid,
        domains: 'https://example.com',
      })
    ).toEqual({
      ok: false,
      message: 'Enter a valid domain name, such as example.com.',
    });
  });
  it('keeps domain-specific refusal messages and normalizes valid input', () => {
    expect(
      validateNetworkSecretForm({
        ...emptyNetworkSecretForm,
        key: 'GH_TOKEN',
        secret: 'x',
        domains: 'example.com',
      })
    ).toEqual({
      ok: false,
      message: 'This variable belongs to managed SCM. Use another name, such as NPM_TOKEN.',
    });
    expect(
      validateNetworkSecretForm({
        ...emptyNetworkSecretForm,
        key: 'NPM_TOKEN',
        secret: 'a\nb',
        domains: 'example.com',
      })
    ).toEqual({
      ok: false,
      message: 'A network secret cannot contain a newline or NUL.',
    });
    expect(
      validateNetworkSecretForm({
        ...emptyNetworkSecretForm,
        key: 'NPM_TOKEN',
        secret: 'x',
        domains: 'github.com',
      })
    ).toEqual({
      ok: false,
      message: 'Network secrets require a public domain outside Kilo and managed SCM hosts',
    });
    expect(
      validateNetworkSecretForm({
        ...emptyNetworkSecretForm,
        key: 'NPM_TOKEN',
        secret: 'secret',
        domains: 'EXAMPLE.COM, api.example.com, example.com',
      })
    ).toEqual({
      ok: true,
      data: {
        key: 'NPM_TOKEN',
        value: 'secret',
        allowedHosts: ['api.example.com', 'example.com'],
        locations: ['header'],
      },
    });
  });
});
