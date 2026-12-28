import { describe, expect, test } from 'vitest';
import {
  isEmailLocalPartFallback,
  isSearchableDisplayName,
  MAX_SEARCHABLE_DISPLAY_NAME_LENGTH,
  preferredProfileDisplayName,
} from './display-name';

describe('display name rules', () => {
  test('accepts trimmed names up to the canonical 200-character bound', () => {
    expect(MAX_SEARCHABLE_DISPLAY_NAME_LENGTH).toBe(200);
    expect(isSearchableDisplayName('Ada Lovelace')).toBe(true);
    expect(isSearchableDisplayName(`  ${'a'.repeat(200)}  `)).toBe(true);
    expect(isSearchableDisplayName('a'.repeat(201))).toBe(false);
  });

  test.each([
    ['email marker', 'ada@example.com'],
    ['full-width email marker', 'ada＠example.com'],
    ['control character', 'Ada\u0000Lovelace'],
    ['newline', 'Ada\nLovelace'],
    ['format character', 'Ada\u200bLovelace'],
    ['invisible filler', 'Ada\u2800'],
    ['placeholder', 'undefined undefined'],
    ['whitespace only', '   '],
  ])('rejects %s', (_label, name) => {
    expect(isSearchableDisplayName(name)).toBe(false);
  });

  test('matches email local-part fallbacks case-insensitively', () => {
    expect(isEmailLocalPartFallback('  WCOYOTE ', 'wcoyote@example.com')).toBe(true);
    expect(isEmailLocalPartFallback('rrunner', ['other@example.com', 'RRunner@example.com'])).toBe(
      true
    );
    expect(isEmailLocalPartFallback('Wile E. Coyote', 'wcoyote@example.com')).toBe(false);
  });

  test('prefers a real searchable name over unsearchable or local-part claims', () => {
    expect(preferredProfileDisplayName('wcoyote', 'Wile E. Coyote', 'wcoyote@example.com')).toBe(
      'Wile E. Coyote'
    );
    expect(preferredProfileDisplayName('Ada Lovelace', 'Ada Byron', 'ada@example.com')).toBe(
      'Ada Lovelace'
    );
    expect(
      preferredProfileDisplayName(`  ${'a'.repeat(201)}  `, 'Wile E. Coyote', 'wcoyote@example.com')
    ).toBe('Wile E. Coyote');
    expect(preferredProfileDisplayName('Ada\u0000Lovelace', 'Wile E. Coyote')).toBe(
      'Wile E. Coyote'
    );
    expect(preferredProfileDisplayName('null', '')).toBe('');
  });
});
