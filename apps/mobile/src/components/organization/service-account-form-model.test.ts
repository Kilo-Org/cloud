import { describe, expect, it } from 'vitest';

import {
  isServiceAccountFormDirty,
  isServiceAccountFormDraft,
  limitInputValue,
  parseOptionalLimitUsd,
  SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD,
  SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD,
  SERVICE_ACCOUNT_NAME_MAX_LENGTH,
  serviceAccountNameError,
} from '@/components/organization/service-account-form-model';

describe('serviceAccountNameError', () => {
  it('requires a name that is not only whitespace or invisible characters', () => {
    expect(serviceAccountNameError('')).toBe('required');
    expect(serviceAccountNameError('   ')).toBe('required');
    expect(serviceAccountNameError('\u200B\u200B')).toBe('required');
  });

  it('rejects ASCII control characters the server refuses', () => {
    expect(serviceAccountNameError('CI\u0000Runner')).toBe('controlCharacters');
    expect(serviceAccountNameError('CI\u001FRunner')).toBe('controlCharacters');
    expect(serviceAccountNameError('CI\u007FRunner')).toBe('controlCharacters');
  });

  it('keeps the server length bound after trimming', () => {
    expect(serviceAccountNameError('a'.repeat(SERVICE_ACCOUNT_NAME_MAX_LENGTH))).toBeNull();
    expect(
      serviceAccountNameError(`  ${'a'.repeat(SERVICE_ACCOUNT_NAME_MAX_LENGTH)}  `)
    ).toBeNull();
    expect(serviceAccountNameError('a'.repeat(SERVICE_ACCOUNT_NAME_MAX_LENGTH + 1))).toBe(
      'tooLong'
    );
  });

  it('accepts an ordinary name with a visible character', () => {
    expect(serviceAccountNameError('CI Eval Runner')).toBeNull();
    expect(serviceAccountNameError('  CI Eval Runner  ')).toBeNull();
  });
});

describe('parseOptionalLimitUsd', () => {
  it('treats a blank value as unlimited', () => {
    expect(parseOptionalLimitUsd('', SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD)).toEqual({
      ok: true,
      value: null,
    });
    expect(parseOptionalLimitUsd('   ', SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD)).toEqual({
      ok: true,
      value: null,
    });
  });

  it('accepts inclusive bounds and decimals', () => {
    expect(parseOptionalLimitUsd('0', SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD)).toEqual({
      ok: true,
      value: 0,
    });
    expect(parseOptionalLimitUsd('12.5', SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD)).toEqual({
      ok: true,
      value: 12.5,
    });
    expect(
      parseOptionalLimitUsd(
        String(SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD),
        SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD
      )
    ).toEqual({ ok: true, value: SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD });
    expect(
      parseOptionalLimitUsd(
        String(SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD),
        SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD
      )
    ).toEqual({ ok: true, value: SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD });
  });

  it('rejects negative values and values above the server maximum', () => {
    expect(parseOptionalLimitUsd('-1', SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD)).toEqual({
      ok: false,
      error: 'outOfRange',
    });
    expect(
      parseOptionalLimitUsd(
        String(SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD + 1),
        SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD
      )
    ).toEqual({ ok: false, error: 'outOfRange' });
    expect(
      parseOptionalLimitUsd(
        String(SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD + 0.01),
        SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD
      )
    ).toEqual({ ok: false, error: 'outOfRange' });
  });

  it('rejects non-numeric and non-finite values', () => {
    expect(parseOptionalLimitUsd('abc', SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD)).toEqual({
      ok: false,
      error: 'invalid',
    });
    expect(parseOptionalLimitUsd('Infinity', SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD)).toEqual({
      ok: false,
      error: 'invalid',
    });
    expect(parseOptionalLimitUsd('1,5', SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD)).toEqual({
      ok: false,
      error: 'invalid',
    });
  });
});

describe('isServiceAccountFormDraft', () => {
  it('accepts the four-field shape and refuses extra or mistyped keys', () => {
    const draft = { name: 'CI', description: '', dailyLimit: '50', monthlyLimit: '' };
    expect(isServiceAccountFormDraft(draft)).toBe(true);
    expect(isServiceAccountFormDraft({ ...draft, extra: true })).toBe(false);
    expect(isServiceAccountFormDraft({ ...draft, dailyLimit: 50 })).toBe(false);
    expect(isServiceAccountFormDraft(null)).toBe(false);
  });
});

describe('isServiceAccountFormDirty', () => {
  it('treats any typed field as a change on a create form', () => {
    const empty = { name: '', description: '', dailyLimit: '', monthlyLimit: '' };
    expect(isServiceAccountFormDirty(empty, null)).toBe(false);
    expect(isServiceAccountFormDirty({ ...empty, name: 'CI' }, null)).toBe(true);
    expect(isServiceAccountFormDirty({ ...empty, dailyLimit: '10' }, null)).toBe(true);
    expect(isServiceAccountFormDirty({ ...empty, name: '   ' }, null)).toBe(false);
  });

  it('compares an edit form against the account it opened with', () => {
    const initial = { name: 'CI', description: 'Runner', dailyLimit: '50', monthlyLimit: '' };
    expect(isServiceAccountFormDirty(initial, initial)).toBe(false);
    expect(isServiceAccountFormDirty({ ...initial, dailyLimit: ' 50 ' }, initial)).toBe(false);
    expect(isServiceAccountFormDirty({ ...initial, name: 'CI2' }, initial)).toBe(true);
    expect(isServiceAccountFormDirty({ ...initial, monthlyLimit: '1000' }, initial)).toBe(true);
  });
});

describe('limitInputValue', () => {
  it('formats a saved limit or leaves unlimited blank', () => {
    expect(limitInputValue(null)).toBe('');
    expect(limitInputValue(0)).toBe('0');
    expect(limitInputValue(12.5)).toBe('12.5');
  });
});
