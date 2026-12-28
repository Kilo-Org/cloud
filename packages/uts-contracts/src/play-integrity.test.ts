import { describe, expect, it } from 'vitest';
import {
  GOOGLE_PLAY_INTEGRITY_DAILY_QUOTA,
  PLAY_INTEGRITY_DAILY_DECODE_BUDGETS,
  PLAY_INTEGRITY_VERDICT_MAX_AGE_MS,
  PLAY_INTEGRITY_VERDICT_MAX_SKEW_MS,
  PlayIntegrityDecodeResponseSchema,
  PlayIntegrityRawTokenPayloadSchema,
  PlayIntegrityTokenPayloadSchema,
  certificateDigestsMatch,
  isPlayIntegrityVerdictFresh,
  parsePlayIntegrityCertificateDigest,
} from './play-integrity';

describe('Play Integrity daily decode budgets', () => {
  it('defaults to Google quota of 10,000 decodes per day', () => {
    expect(GOOGLE_PLAY_INTEGRITY_DAILY_QUOTA).toBe(10_000);
  });

  it('allocates positive integer daily budgets summing within the provider quota', () => {
    const allocations = Object.values(PLAY_INTEGRITY_DAILY_DECODE_BUDGETS);
    for (const allocation of allocations) {
      expect(Number.isInteger(allocation)).toBe(true);
      expect(allocation).toBeGreaterThan(0);
    }
    const total = allocations.reduce((sum, allocation) => sum + allocation, 0);
    expect(total).toBeLessThanOrEqual(GOOGLE_PLAY_INTEGRITY_DAILY_QUOTA);
  });
});

const NOW = Date.UTC(2026, 10, 27, 12);
const DIGEST = new Uint8Array(32).fill(0xab);
const DIGEST_HEX = 'ab'.repeat(32);
const DIGEST_BASE64 = 'q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s=';
const DIGEST_BASE64URL = 'q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s';

function rawPayload(overrides: { timestampMillis?: string } = {}) {
  return {
    requestDetails: {
      requestPackageName: 'com.kilocode.kiloapp',
      requestHash: 'hash',
      timestampMillis: overrides.timestampMillis ?? String(NOW),
    },
    appIntegrity: {
      appRecognitionVerdict: 'PLAY_RECOGNIZED',
      packageName: 'com.kilocode.kiloapp',
      certificateSha256Digest: ['ignored'],
    },
    deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
  };
}

describe('Play Integrity verdict schema', () => {
  it('parses the raw decode response and timestamp string', () => {
    const envelope = { tokenPayloadExternal: rawPayload() };
    expect(PlayIntegrityDecodeResponseSchema.safeParse(envelope).success).toBe(true);
    const raw = PlayIntegrityRawTokenPayloadSchema.parse(rawPayload());
    expect(raw.requestDetails.timestampMillis).toBe(String(NOW));
    const parsed = PlayIntegrityTokenPayloadSchema.parse(rawPayload());
    expect(parsed.requestDetails.timestampMillis).toBe(NOW);
  });

  it('accepts classic nonce and accountDetails fields', () => {
    const payload = {
      ...rawPayload(),
      requestDetails: {
        requestPackageName: 'com.kilocode.kiloapp',
        nonce: 'classic-nonce',
        timestampMillis: String(NOW),
      },
      accountDetails: { appLicensingVerdict: 'LICENSED' },
    };
    const parsed = PlayIntegrityTokenPayloadSchema.parse(payload);
    expect(parsed.requestDetails.nonce).toBe('classic-nonce');
  });

  it('rejects a payload without a decimal timestamp', () => {
    const payload = rawPayload();
    payload.requestDetails.timestampMillis = '';
    expect(PlayIntegrityTokenPayloadSchema.safeParse(payload).success).toBe(false);
  });
});

describe('Play Integrity freshness bounds', () => {
  it('uses a five-minute max age and one-minute max future skew', () => {
    expect(PLAY_INTEGRITY_VERDICT_MAX_AGE_MS).toBe(5 * 60 * 1000);
    expect(PLAY_INTEGRITY_VERDICT_MAX_SKEW_MS).toBe(60 * 1000);
    expect(isPlayIntegrityVerdictFresh(NOW, NOW)).toBe(true);
    expect(isPlayIntegrityVerdictFresh(NOW - 5 * 60 * 1000, NOW)).toBe(true);
    expect(isPlayIntegrityVerdictFresh(NOW + 60 * 1000, NOW)).toBe(true);
    expect(isPlayIntegrityVerdictFresh(NOW - 5 * 60 * 1000 - 1, NOW)).toBe(false);
    expect(isPlayIntegrityVerdictFresh(NOW + 60 * 1000 + 1, NOW)).toBe(false);
  });
});

describe('Play Integrity certificate digests', () => {
  it('parses every accepted 32-byte encoding and rejects other sizes', () => {
    const colons = DIGEST_HEX.toUpperCase().match(/../g)!.join(':');
    const encodings = [DIGEST_HEX, colons, DIGEST_BASE64, DIGEST_BASE64URL];
    for (const value of encodings) {
      expect(parsePlayIntegrityCertificateDigest(value)).toEqual(DIGEST);
    }
    expect(parsePlayIntegrityCertificateDigest('zz'.repeat(32))).toBeNull();
    expect(parsePlayIntegrityCertificateDigest('AAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBeNull();
  });

  it('matches canonical 32-byte digests across encodings and bytes', () => {
    expect(certificateDigestsMatch([DIGEST_BASE64URL], [DIGEST_HEX])).toBe(true);
    expect(certificateDigestsMatch([DIGEST_HEX], [DIGEST])).toBe(true);
    expect(certificateDigestsMatch(['01'.repeat(32)], [DIGEST])).toBe(false);
    expect(certificateDigestsMatch(['not-a-digest'], [DIGEST])).toBe(false);
  });
});
