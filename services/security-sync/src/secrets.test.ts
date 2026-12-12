import { describe, expect, it } from 'vitest';

import { secretsSource } from './secrets.js';

describe('secretsSource', () => {
  it('defaults to secrets-store', () => {
    expect(secretsSource({})).toBe('secrets-store');
  });

  it.each(['secrets-store', 'sts'] as const)('accepts %s', source => {
    expect(secretsSource({ SECRETS_SOURCE: source })).toBe(source);
  });

  it.each(['legacy', 'STS', ''])('returns undefined for %j', source => {
    expect(secretsSource({ SECRETS_SOURCE: source })).toBeUndefined();
  });

  it('fixes production on STS whatever SECRETS_SOURCE says', () => {
    expect(secretsSource({ ENVIRONMENT: 'production', SECRETS_SOURCE: 'secrets-store' })).toBe(
      'sts'
    );
  });
});
