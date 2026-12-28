import { describe, expect, it } from 'vitest';

import {
  DISPLAY_NAME_ERROR_KEYS,
  MAX_SELF_SERVE_DISPLAY_NAME_LENGTH,
  submittedDisplayName,
  validateEditableDisplayName,
} from './profile-display-name';

describe('validateEditableDisplayName', () => {
  it('trims a valid display name and returns the trimmed value', () => {
    expect(validateEditableDisplayName('  Ada Lovelace  ')).toEqual({
      ok: true,
      value: 'Ada Lovelace',
    });
    expect(validateEditableDisplayName('a'.repeat(MAX_SELF_SERVE_DISPLAY_NAME_LENGTH))).toEqual({
      ok: true,
      value: 'a'.repeat(MAX_SELF_SERVE_DISPLAY_NAME_LENGTH),
    });
  });

  it('requires a non-empty name after trimming', () => {
    expect(validateEditableDisplayName('')).toEqual({ ok: false, error: 'required' });
    expect(validateEditableDisplayName('   ')).toEqual({ ok: false, error: 'required' });
  });

  it('rejects names over the self-serve length limit', () => {
    expect(validateEditableDisplayName('a'.repeat(MAX_SELF_SERVE_DISPLAY_NAME_LENGTH + 1))).toEqual(
      { ok: false, error: 'tooLong' }
    );
  });

  it('rejects ASCII and full-width at signs', () => {
    expect(validateEditableDisplayName('ada@example.com')).toEqual({
      ok: false,
      error: 'containsAt',
    });
    expect(validateEditableDisplayName('ada＠example.com')).toEqual({
      ok: false,
      error: 'containsAt',
    });
  });

  it('rejects names the shared searchable rule refuses or without letters or numbers', () => {
    expect(validateEditableDisplayName('undefined')).toEqual({ ok: false, error: 'invalid' });
    expect(validateEditableDisplayName('😀')).toEqual({ ok: false, error: 'invalid' });
    expect(validateEditableDisplayName('Ada\u200BLovelace')).toEqual({
      ok: false,
      error: 'invalid',
    });
  });

  it('applies the rules in the web editor order', () => {
    expect(validateEditableDisplayName('@'.repeat(MAX_SELF_SERVE_DISPLAY_NAME_LENGTH + 1))).toEqual(
      { ok: false, error: 'tooLong' }
    );
    expect(validateEditableDisplayName('   ')).toEqual({ ok: false, error: 'required' });
  });

  it('maps every failure to a localized error key', () => {
    expect(DISPLAY_NAME_ERROR_KEYS).toEqual({
      required: 'profile.editProfile.displayNameRequired',
      tooLong: 'profile.editProfile.displayNameTooLong',
      containsAt: 'profile.editProfile.displayNameAtSign',
      invalid: 'profile.editProfile.displayNameInvalid',
    });
  });
});

describe('submittedDisplayName', () => {
  it('omits an unchanged value after trimming', () => {
    expect(submittedDisplayName(' Ada Lovelace ', 'Ada Lovelace')).toBeUndefined();
    expect(submittedDisplayName('', '')).toBeUndefined();
  });

  it('returns the trimmed edit when the value changed', () => {
    expect(submittedDisplayName(' Grace Hopper ', 'Ada Lovelace')).toBe('Grace Hopper');
  });
});
