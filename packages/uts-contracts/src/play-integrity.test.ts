import { describe, expect, it } from 'vitest';
import {
  PLAY_INTEGRITY_REFUSALS,
  PLAY_INTEGRITY_VERDICT_MAX_AGE_MS,
  PLAY_INTEGRITY_VERDICT_MAX_SKEW_MS,
  PlayIntegrityDecodeResponseSchema,
  PlayIntegrityStrictVerdictSchema,
  PlayIntegrityVerdictSchema,
  hasAcceptedPlayIntegrityCertificate,
  isPlayIntegrityVerdictFresh,
  parsePlayIntegrityCertificateDigest,
  playIntegrityDigestToHex,
} from './play-integrity';

const DIGEST = new Uint8Array(32).fill(0xab);
const DIGEST_BASE64URL = btoa(String.fromCharCode(...DIGEST))
  .replaceAll('+', '-')
  .replaceAll('/', '_')
  .replace(/=+$/, '');

describe('Play Integrity certificate digests', () => {
  it('parses hex with or without colons and base64 or base64url into the same bytes', () => {
    const hex = playIntegrityDigestToHex(DIGEST);
    const colonHex = hex.toUpperCase().match(/../g)?.join(':') ?? '';
    const base64 = btoa(String.fromCharCode(...DIGEST));
    for (const value of [hex, colonHex, DIGEST_BASE64URL, base64]) {
      expect(parsePlayIntegrityCertificateDigest(value)).toEqual(DIGEST);
    }
  });

  it('rejects malformed digests and keeps base64 case-sensitive', () => {
    expect(parsePlayIntegrityCertificateDigest('abc')).toBeNull();
    expect(hasAcceptedPlayIntegrityCertificate([DIGEST], [DIGEST_BASE64URL.toUpperCase()])).toBe(
      false
    );
    expect(hasAcceptedPlayIntegrityCertificate([DIGEST], [DIGEST_BASE64URL])).toBe(true);
    expect(hasAcceptedPlayIntegrityCertificate([DIGEST_BASE64URL], [DIGEST])).toBe(true);
    expect(hasAcceptedPlayIntegrityCertificate([DIGEST], undefined)).toBe(false);
  });
});

describe('Play Integrity verdict freshness', () => {
  const now = 10_000_000;

  it('accepts verdicts within the max age and clock skew', () => {
    expect(isPlayIntegrityVerdictFresh(now - PLAY_INTEGRITY_VERDICT_MAX_AGE_MS, now)).toBe(true);
    expect(isPlayIntegrityVerdictFresh(now + PLAY_INTEGRITY_VERDICT_MAX_SKEW_MS, now)).toBe(true);
  });

  it('refuses verdicts older than max age or ahead of max skew', () => {
    expect(isPlayIntegrityVerdictFresh(now - PLAY_INTEGRITY_VERDICT_MAX_AGE_MS - 1, now)).toBe(
      false
    );
    expect(isPlayIntegrityVerdictFresh(now + PLAY_INTEGRITY_VERDICT_MAX_SKEW_MS + 1, now)).toBe(
      false
    );
  });
});

describe('Play Integrity verdict schemas', () => {
  it('accepts a partial diagnostic verdict and classic nonce requests', () => {
    const parsed = PlayIntegrityVerdictSchema.parse({
      requestDetails: { nonce: 'n', timestampMillis: '1000' },
      appIntegrity: { appRecognitionVerdict: 'UNEVALUATED' },
    });
    expect(parsed.requestDetails?.nonce).toBe('n');
    expect(parsed.requestDetails?.timestampMillis).toBe(1000);
    expect(parsed.deviceIntegrity).toBeUndefined();
  });

  it('requires the strict fields UTS checks', () => {
    const strict = {
      requestDetails: {
        requestPackageName: 'com.example.app',
        requestHash: 'h',
        timestampMillis: '1000',
      },
      appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED' },
      deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
    };
    const parsed = PlayIntegrityStrictVerdictSchema.parse(strict);
    expect(parsed.requestDetails.timestampMillis).toBe(1000);
    expect(
      PlayIntegrityStrictVerdictSchema.safeParse({
        ...strict,
        requestDetails: { requestPackageName: 'com.example.app' },
      }).success
    ).toBe(false);
  });

  it('parses the decode response envelope', () => {
    expect(PlayIntegrityDecodeResponseSchema.parse({ tokenPayloadExternal: {} })).toEqual({
      tokenPayloadExternal: {},
    });
  });

  it('enumerates every canonical refusal', () => {
    expect(PLAY_INTEGRITY_REFUSALS).toEqual([
      'token_invalid',
      'request_hash_mismatch',
      'package_mismatch',
      'stale',
      'app_not_recognized',
      'certificate_mismatch',
      'device_integrity',
    ]);
  });
});
