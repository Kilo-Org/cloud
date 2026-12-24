import { describe, expect, it } from '@jest/globals';
import { internalBotUserEmail } from '@kilocode/uts-contracts';
import {
  internalBotAccountIssue,
  isEligibleInternalBotAccount,
  type InternalBotAccountRow,
} from './eligibility';

function eligibleRow(overrides: Partial<InternalBotAccountRow> = {}): InternalBotAccountRow {
  return {
    id: 'bot-internal-catalog',
    is_bot: true,
    blocked_at: null,
    blocked_reason: null,
    api_token_pepper: 'pepper',
    is_admin: false,
    is_super_admin: false,
    google_user_email: internalBotUserEmail('catalog'),
    ...overrides,
  };
}

describe('internalBotAccountIssue', () => {
  it('accepts a canonical internal bot account', () => {
    expect(internalBotAccountIssue(eligibleRow())).toBeNull();
    expect(isEligibleInternalBotAccount(eligibleRow())).toBe(true);
  });

  it.each<[string, Partial<InternalBotAccountRow>, string]>([
    ['a non-bot-internal id', { id: 'human-user' }, 'not-an-internal-bot-id'],
    ['a malformed bot-internal id', { id: 'bot-internal-Not_Valid' }, 'not-an-internal-bot-id'],
    ['a bare prefix', { id: 'bot-internal-' }, 'not-an-internal-bot-id'],
    ['is_bot false', { is_bot: false }, 'not-a-bot'],
    ['blocked_at set', { blocked_at: '2026-10-01T00:00:00.000Z' }, 'blocked'],
    ['blocked_reason set', { blocked_reason: 'retired' }, 'blocked'],
    ['an empty pepper', { api_token_pepper: '' }, 'missing-api-token-pepper'],
    ['a blank pepper', { api_token_pepper: '  ' }, 'missing-api-token-pepper'],
    ['a null pepper', { api_token_pepper: null }, 'missing-api-token-pepper'],
    ['is_admin true', { is_admin: true }, 'staff'],
    ['is_super_admin true', { is_super_admin: true }, 'staff'],
    ['a wrong email', { google_user_email: 'someone@example.com' }, 'wrong-email'],
    ['an empty email', { google_user_email: '' }, 'wrong-email'],
  ])('rejects %s', (_label, overrides, issue) => {
    const row = eligibleRow(overrides);
    expect(internalBotAccountIssue(row)).toBe(issue);
    expect(isEligibleInternalBotAccount(row)).toBe(false);
  });

  it('checks canonical email against the slug in the id', () => {
    expect(
      internalBotAccountIssue(
        eligibleRow({
          id: 'bot-internal-benchmark',
          google_user_email: internalBotUserEmail('catalog'),
        })
      )
    ).toBe('wrong-email');
  });

  it('reports the first failing rule in deterministic order', () => {
    expect(
      internalBotAccountIssue({
        id: 'not-an-internal-bot',
        is_bot: false,
        blocked_at: '2026-10-01T00:00:00.000Z',
        blocked_reason: 'retired',
        api_token_pepper: '',
        is_admin: true,
        is_super_admin: true,
        google_user_email: '',
      })
    ).toBe('not-an-internal-bot-id');
    expect(
      internalBotAccountIssue(
        eligibleRow({
          is_bot: false,
          blocked_at: '2026-10-01T00:00:00.000Z',
          api_token_pepper: '',
          is_admin: true,
          google_user_email: '',
        })
      )
    ).toBe('not-a-bot');
    expect(
      internalBotAccountIssue(
        eligibleRow({
          blocked_at: '2026-10-01T00:00:00.000Z',
          api_token_pepper: '',
          is_admin: true,
          google_user_email: '',
        })
      )
    ).toBe('blocked');
    expect(
      internalBotAccountIssue(
        eligibleRow({ api_token_pepper: '', is_admin: true, google_user_email: '' })
      )
    ).toBe('missing-api-token-pepper');
    expect(internalBotAccountIssue(eligibleRow({ is_admin: true, google_user_email: '' }))).toBe(
      'staff'
    );
  });
});
