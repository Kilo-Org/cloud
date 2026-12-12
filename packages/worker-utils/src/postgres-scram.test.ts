import { describe, expect, it } from 'vitest';
import {
  SCRAM_VERIFIER_PATTERN,
  randomPostgresPassword,
  scramVerifier,
} from './postgres-scram';

describe('scramVerifier', () => {
  it('is deterministic for a fixed salt and matches the verifier pattern', async () => {
    const salt = new Uint8Array(16).fill(7);
    const first = await scramVerifier('correct horse battery staple', salt);
    const second = await scramVerifier('correct horse battery staple', salt);

    expect(first).toBe(second);
    expect(first).toMatch(SCRAM_VERIFIER_PATTERN);
    expect(first.startsWith('SCRAM-SHA-256$4096:')).toBe(true);
  });

  it('differs across passwords and across random salts', async () => {
    const salt = new Uint8Array(16).fill(7);
    expect(await scramVerifier('one', salt)).not.toBe(await scramVerifier('two', salt));
    expect(await scramVerifier('one')).not.toBe(await scramVerifier('one'));
  });
});

describe('randomPostgresPassword', () => {
  it('is 43 base64url characters and differs per call', () => {
    const first = randomPostgresPassword();
    const second = randomPostgresPassword();

    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first).not.toBe(second);
  });

  it('feeds scramVerifier a password whose verifier matches the pattern', async () => {
    expect(await scramVerifier(randomPostgresPassword())).toMatch(SCRAM_VERIFIER_PATTERN);
  });
});
