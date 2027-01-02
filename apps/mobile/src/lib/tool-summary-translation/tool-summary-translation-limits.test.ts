import { describe, expect, it, vi } from 'vitest';

import {
  TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH as CACHE_MAX_TEXT_LENGTH,
  TOOL_SUMMARY_TRANSLATION_MAX_TRANSLATION_LENGTH as CACHE_MAX_TRANSLATION_LENGTH,
} from '@/lib/persist/tool-summary-translation-cache';
import {
  TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH as CLIENT_MAX_TEXT_LENGTH,
  TOOL_SUMMARY_TRANSLATION_MAX_TRANSLATION_LENGTH as CLIENT_MAX_TRANSLATION_LENGTH,
} from '@/lib/tool-summary-translation/tool-summary-translation-client';
import {
  TOOL_SUMMARY_TRANSLATION_MAX_BATCH_CHARS,
  TOOL_SUMMARY_TRANSLATION_MAX_BATCH_TEXTS,
  TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH,
  TOOL_SUMMARY_TRANSLATION_MAX_TRANSLATION_LENGTH,
} from '@/lib/tool-summary-translation/tool-summary-translation-limits';
import { TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH as RUNTIME_MAX_TEXT_LENGTH } from '@/lib/tool-summary-translation/tool-summary-translation-runtime';

vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'https://api.example.com',
}));
vi.mock('@/lib/auth/uts-api', () => ({
  gatewayAccessToken: vi.fn(),
  gatewayOrigin: () => 'https://api.example.com',
}));
vi.mock('@/lib/auth/secure-store-value', () => ({
  readStoredValue: vi.fn(),
}));
vi.mock('@/lib/organization-selection-value', () => ({
  organizationIdFromStoredSelection: vi.fn(),
}));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(),
}));
vi.mock('@/lib/telemetry/secure-store-events', () => ({
  reportSecureStoreFailure: vi.fn(),
}));
vi.mock('@/lib/persist/encrypted-kv', () => ({}));

describe('tool-summary translation limits', () => {
  it('declares the canonical boundary values once', () => {
    expect(TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH).toBe(500);
    expect(TOOL_SUMMARY_TRANSLATION_MAX_TRANSLATION_LENGTH).toBe(2000);
    expect(TOOL_SUMMARY_TRANSLATION_MAX_BATCH_TEXTS).toBe(20);
    expect(TOOL_SUMMARY_TRANSLATION_MAX_BATCH_CHARS).toBe(4000);
  });

  it('re-exports the same values from every consuming surface', () => {
    expect(RUNTIME_MAX_TEXT_LENGTH).toBe(TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH);
    expect(CLIENT_MAX_TEXT_LENGTH).toBe(TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH);
    expect(CLIENT_MAX_TRANSLATION_LENGTH).toBe(TOOL_SUMMARY_TRANSLATION_MAX_TRANSLATION_LENGTH);
    expect(CACHE_MAX_TEXT_LENGTH).toBe(TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH);
    expect(CACHE_MAX_TRANSLATION_LENGTH).toBe(TOOL_SUMMARY_TRANSLATION_MAX_TRANSLATION_LENGTH);
  });
});
