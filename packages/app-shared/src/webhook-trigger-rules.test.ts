import { describe, expect, it } from 'vitest';

import {
  AGENT_MODE_MAX_LENGTH,
  MIN_WEBHOOK_SECRET_LENGTH,
  RESERVED_TRIGGER_IDS,
  TRIGGER_ID_MAX_LENGTH,
  TRIGGER_ID_MIN_CREATE_LENGTH,
  decodeWebhookTriggerCursor,
  encodeWebhookTriggerCursor,
  isReservedTriggerId,
  isValidWebhookTriggerMode,
  meetsWebhookSecretStrength,
  normalizeTriggerId,
  triggerNameProblem,
} from './webhook-trigger-rules';

describe('triggerNameProblem', () => {
  it('requires a name', () => {
    expect(triggerNameProblem('', 'create')).toBe('required');
    expect(triggerNameProblem('', 'edit')).toBe('required');
  });

  it('enforces the shared length bounds', () => {
    expect(TRIGGER_ID_MIN_CREATE_LENGTH).toBe(8);
    expect(TRIGGER_ID_MAX_LENGTH).toBe(64);
    expect(triggerNameProblem('a'.repeat(7), 'create')).toBe('tooShort');
    expect(triggerNameProblem('a'.repeat(8), 'create')).toBeNull();
    expect(triggerNameProblem('a'.repeat(64), 'edit')).toBeNull();
    expect(triggerNameProblem('a'.repeat(65), 'edit')).toBe('tooLong');
  });

  it('keeps existing short stored IDs editable', () => {
    expect(triggerNameProblem('a', 'edit')).toBeNull();
    expect(triggerNameProblem('nightly-deps', 'edit')).toBeNull();
  });

  it('rejects characters outside the lowercase slug pattern', () => {
    expect(triggerNameProblem('Nightly', 'edit')).toBe('characters');
    expect(triggerNameProblem('nightly_deps', 'edit')).toBe('characters');
    expect(triggerNameProblem('nightly.dev', 'edit')).toBe('characters');
  });

  it('rejects every reserved ID on create and edit', () => {
    for (const id of RESERVED_TRIGGER_IDS) {
      expect(isReservedTriggerId(id)).toBe(true);
      expect(triggerNameProblem(id, 'create')).toBe('reserved');
      expect(triggerNameProblem(id, 'edit')).toBe('reserved');
    }
    expect(isReservedTriggerId('nightly-deps')).toBe(false);
  });
});

describe('normalizeTriggerId', () => {
  it('lowercases, hyphenates whitespace, and strips invalid characters', () => {
    expect(normalizeTriggerId('My Nightly_Deps!')).toBe('my-nightlydeps');
  });
});

describe('isValidWebhookTriggerMode', () => {
  it('accepts named modes up to the shared maximum', () => {
    expect(AGENT_MODE_MAX_LENGTH).toBe(50);
    expect(isValidWebhookTriggerMode('code')).toBe(true);
    expect(isValidWebhookTriggerMode('team-reviewer-2')).toBe(true);
    expect(isValidWebhookTriggerMode('a')).toBe(true);
    expect(isValidWebhookTriggerMode('a'.repeat(50))).toBe(true);
  });

  it('rejects custom, overlong, and malformed modes', () => {
    expect(isValidWebhookTriggerMode('')).toBe(false);
    expect(isValidWebhookTriggerMode('custom')).toBe(false);
    expect(isValidWebhookTriggerMode('a'.repeat(51))).toBe(false);
    expect(isValidWebhookTriggerMode('Reviewer')).toBe(false);
    expect(isValidWebhookTriggerMode('team_reviewer')).toBe(false);
    expect(isValidWebhookTriggerMode('1reviewer')).toBe(false);
    expect(isValidWebhookTriggerMode('-reviewer')).toBe(false);
  });
});

describe('meetsWebhookSecretStrength', () => {
  it('requires the shared minimum after trimming', () => {
    expect(MIN_WEBHOOK_SECRET_LENGTH).toBe(16);
    expect(meetsWebhookSecretStrength('a'.repeat(15))).toBe(false);
    expect(meetsWebhookSecretStrength(`  ${'a'.repeat(15)}  `)).toBe(false);
    expect(meetsWebhookSecretStrength('a'.repeat(16))).toBe(true);
    expect(meetsWebhookSecretStrength(`  ${'a'.repeat(16)}  `)).toBe(true);
  });

  it('leaves a missing optional secret to the caller', () => {
    expect(meetsWebhookSecretStrength(undefined)).toBe(true);
    expect(meetsWebhookSecretStrength(null)).toBe(true);
  });
});

describe('webhook trigger list cursors', () => {
  const cursor = {
    createdAt: '2026-01-01 00:00:00.123456+00',
    id: '00000000-0000-4000-8000-000000000010',
  };

  it('round-trips the full-precision timestamp and id', () => {
    const encoded = encodeWebhookTriggerCursor(cursor);
    expect(encoded).toContain(cursor.createdAt);
    expect(decodeWebhookTriggerCursor(encoded)).toEqual(cursor);
  });

  it('rejects malformed cursors instead of resolving them against a row', () => {
    expect(decodeWebhookTriggerCursor('')).toBeNull();
    expect(decodeWebhookTriggerCursor(cursor.id)).toBeNull();
    expect(decodeWebhookTriggerCursor(`not-a-timestamp|${cursor.id}`)).toBeNull();
    expect(decodeWebhookTriggerCursor(`${cursor.createdAt}|not-a-uuid`)).toBeNull();
    expect(decodeWebhookTriggerCursor(`${cursor.createdAt}|${cursor.id}|extra`)).toBeNull();
  });
});
