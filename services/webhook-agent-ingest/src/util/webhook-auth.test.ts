import { describe, expect, it } from 'vitest';
import {
  assertCreatorWebhookSecretStrength,
  compareWebhookSecret,
  hashWebhookSecret,
  MIN_CREATOR_WEBHOOK_SECRET_LENGTH,
  normalizeAuthHeader,
  sanitizeWebhookAuth,
  type StoredWebhookAuth,
} from './webhook-auth';

describe('webhook-auth helpers', () => {
  it('normalizes header names to lowercase without surrounding whitespace', () => {
    expect(normalizeAuthHeader(' X-Webhook-Secret ')).toBe('x-webhook-secret');
    expect(normalizeAuthHeader('x-webhook-secret')).toBe('x-webhook-secret');
  });

  it('produces deterministic secret hashes', async () => {
    const first = await hashWebhookSecret('super-secret');
    const second = await hashWebhookSecret('super-secret');
    const different = await hashWebhookSecret('another-secret');

    expect(first).toHaveLength(64);
    expect(first).toBe(second);
    expect(first).not.toBe(different);
  });

  it('compares secrets in constant time', async () => {
    const hash = await hashWebhookSecret('shared-secret');
    await expect(compareWebhookSecret(hash, 'shared-secret')).resolves.toBe(true);
    await expect(compareWebhookSecret(hash, 'wrong-secret')).resolves.toBe(false);
  });

  it('requires a creator secret of at least the shared minimum after trimming', () => {
    expect(MIN_CREATOR_WEBHOOK_SECRET_LENGTH).toBe(16);
    expect(() => assertCreatorWebhookSecretStrength(`  ${'a'.repeat(15)}  `)).toThrow(
      'Webhook auth secret must be at least 16 characters for creator execution'
    );
    expect(() => assertCreatorWebhookSecretStrength('a'.repeat(16))).not.toThrow();
    expect(() => assertCreatorWebhookSecretStrength(undefined)).not.toThrow();
    expect(() => assertCreatorWebhookSecretStrength(null)).not.toThrow();
  });

  it('sanitizes stored auth metadata for responses', () => {
    const stored: StoredWebhookAuth = {
      header: 'x-webhook-secret',
      secretHash: 'abc123',
    };

    expect(sanitizeWebhookAuth(stored)).toEqual({
      webhookAuthHeader: 'x-webhook-secret',
      webhookAuthConfigured: true,
    });
    expect(sanitizeWebhookAuth(null)).toEqual({
      webhookAuthHeader: undefined,
      webhookAuthConfigured: false,
    });
  });
});
