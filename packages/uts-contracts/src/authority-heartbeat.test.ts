import { describe, expect, it } from 'vitest';
import {
  UTS_AUTHORITY_READINESS_CHECK_PATH,
  UTS_AUTHORITY_READINESS_HEARTBEAT_PATH,
  UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS,
  UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS,
  UTS_WEB_HEARTBEAT_MAX_WINDOW_MS,
  WebAuthorityReadinessCheckAnswerSchema,
  WebAuthorityReadinessCheckRequestSchema,
} from './authority-heartbeat';
import { UTS_OAUTH_PROVIDERS } from './signin-methods';
import {
  UTS_ADDITIONAL_IMPORT_PROVIDERS,
  UTS_BASE_IMPORT_PROVIDERS,
  UtsAdditionalImportProviderSchema,
} from './subjects';

describe('authority readiness contracts', () => {
  it('names the readiness routes once', () => {
    expect(UTS_AUTHORITY_READINESS_HEARTBEAT_PATH).toBe('/internal/authority/readiness/heartbeat');
    expect(UTS_AUTHORITY_READINESS_CHECK_PATH).toBe('/internal/authority/readiness/check');
  });

  it('derives the heartbeat acceptance ceiling from the window and clock skew', () => {
    expect(UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS).toBe(
      UTS_WEB_HEARTBEAT_MAX_WINDOW_MS + UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS
    );
    expect(UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS).toBe(15_250);
  });

  it('accepts only the strict empty check request', () => {
    expect(WebAuthorityReadinessCheckRequestSchema.safeParse({}).success).toBe(true);
    expect(WebAuthorityReadinessCheckRequestSchema.safeParse({ ready: true }).success).toBe(false);
    expect(WebAuthorityReadinessCheckRequestSchema.safeParse(null).success).toBe(false);
  });

  it('accepts only the exact ready check answer', () => {
    expect(WebAuthorityReadinessCheckAnswerSchema.safeParse({ outcome: 'ready' }).success).toBe(
      true
    );
    expect(WebAuthorityReadinessCheckAnswerSchema.safeParse({ outcome: 'off' }).success).toBe(
      false
    );
    expect(
      WebAuthorityReadinessCheckAnswerSchema.safeParse({ outcome: 'ready', extra: true }).success
    ).toBe(false);
  });
});

describe('bulk-import provider contracts', () => {
  it('partitions every importable provider into base and additional without overlap', () => {
    const importable = [...UTS_OAUTH_PROVIDERS, 'workos', 'email'] as const;
    const base: readonly string[] = UTS_BASE_IMPORT_PROVIDERS;
    const additional: readonly string[] = UTS_ADDITIONAL_IMPORT_PROVIDERS;
    expect(new Set([...base, ...additional]).size).toBe(importable.length);
    expect([...base, ...additional].sort()).toEqual([...importable].sort());
    expect(additional.filter(provider => base.includes(provider))).toEqual([]);
    expect(new Set(additional).size).toBe(additional.length);
  });

  it('derives the schema and length cap from the canonical provider list', () => {
    expect(UTS_ADDITIONAL_IMPORT_PROVIDERS).toEqual(
      [...UTS_OAUTH_PROVIDERS, 'workos', 'email'].filter(
        provider => !(UTS_BASE_IMPORT_PROVIDERS as readonly string[]).includes(provider)
      )
    );
    for (const provider of UTS_ADDITIONAL_IMPORT_PROVIDERS) {
      expect(UtsAdditionalImportProviderSchema.safeParse(provider).success).toBe(true);
    }
    for (const provider of UTS_BASE_IMPORT_PROVIDERS) {
      expect(UtsAdditionalImportProviderSchema.safeParse(provider).success).toBe(false);
    }
    expect(UtsAdditionalImportProviderSchema.safeParse('not-a-provider').success).toBe(false);
  });
});
