import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  UTS_ATTESTATION_TYPES,
  UTS_NOTICE_ATTEMPT_OUTCOMES,
  UTS_NOTICE_CHANNELS,
  UTS_NOTICE_DELIVERY_MAX_ROUNDS,
  UTS_NOTICE_DELIVERY_STATES,
  UTS_NOTICE_KINDS,
  UTS_NOTICE_OUT_OF_BAND_CHANNELS,
  UTS_NOTICE_RETRYABLE_ATTEMPT_OUTCOME,
  UTS_NOTICE_SENT_ATTEMPT_OUTCOME,
  UTS_NOTICE_TERMINAL_ATTEMPT_OUTCOMES,
  UTS_SIGN_IN_PROVIDERS,
  UTS_TICKET_PURPOSES,
} from '@kilocode/uts-contracts';
import {
  attestationType,
  noticeAttemptOutcome,
  noticeAttempts,
  noticeChannel,
  noticeDelivery,
  noticeKind,
  notices,
  signInProvider,
  ticketPurpose,
} from '../../src/db/tables';

/**
 * The persisted PostgreSQL enum values and their established order. The Drizzle declarations and
 * the shared contracts must both match these lists; neither can drift without failing this test.
 */
const PERSISTED_ATTESTATION_TYPES = [
  'app_attest_key',
  'app_attest_assertion',
  'play_integrity',
  'e2e_ed25519',
] as const;
const PERSISTED_NOTICE_KINDS = [
  'new_device_network',
  'sign_in_method_changed',
  'primary_email_changed',
  'credential_created',
  'device_sign_in_approved',
  'ci_trust_policy_changed',
  'third_party_client_approved',
  'sessions_revoked',
  'suspicious_sign_in',
  'sign_in_code_stopped',
  'bot_key_flagged',
  'credential_leaked',
] as const;
const PERSISTED_NOTICE_ATTEMPT_OUTCOMES = [
  'sent',
  'no_target',
  'not_configured',
  'retryable_failure',
  'permanent_failure',
] as const;
const PERSISTED_NOTICE_CHANNELS = ['push', 'email', 'in_app'] as const;
const PERSISTED_NOTICE_OUT_OF_BAND_CHANNELS = ['push', 'email'] as const;
const PERSISTED_NOTICE_DELIVERY_STATES = ['pending', 'sending', 'delivered', 'failed'] as const;
const PERSISTED_SIGN_IN_PROVIDERS = [
  'google',
  'openai',
  'anthropic',
  'anaconda',
  'apple',
  'github',
  'gitlab',
  'discord',
  'linkedin',
  'workos',
  'email',
] as const;
const PERSISTED_TICKET_PURPOSES = [
  'sign_in',
  'stream',
  'terminal',
  'preview',
  'dispatch',
  'download',
] as const;

function checkSql(table: Parameters<typeof getTableConfig>[0], name: string): string {
  const check = getTableConfig(table).checks.find(check => check.name === name);
  if (check === undefined) throw new Error(`missing check constraint ${name}`);
  return new PgDialect().sqlToQuery(check.value).sql;
}

describe('database enums derive from shared contracts', () => {
  it('keeps the attestation type enum and contract list in the persisted order', () => {
    expect(UTS_ATTESTATION_TYPES).toEqual(PERSISTED_ATTESTATION_TYPES);
    expect(attestationType.enumValues).toEqual(PERSISTED_ATTESTATION_TYPES);
  });

  it('keeps the notice kind, attempt outcome, and delivery enums in the persisted order', () => {
    expect(UTS_NOTICE_KINDS).toEqual(PERSISTED_NOTICE_KINDS);
    expect(noticeKind.enumValues).toEqual(PERSISTED_NOTICE_KINDS);
    expect(UTS_NOTICE_ATTEMPT_OUTCOMES).toEqual(PERSISTED_NOTICE_ATTEMPT_OUTCOMES);
    expect(noticeAttemptOutcome.enumValues).toEqual(PERSISTED_NOTICE_ATTEMPT_OUTCOMES);
    expect(UTS_NOTICE_DELIVERY_STATES).toEqual(PERSISTED_NOTICE_DELIVERY_STATES);
    expect(noticeDelivery.enumValues).toEqual(PERSISTED_NOTICE_DELIVERY_STATES);
  });

  it('keeps the notice channel enum and out-of-band list in the persisted order', () => {
    expect(UTS_NOTICE_OUT_OF_BAND_CHANNELS).toEqual(PERSISTED_NOTICE_OUT_OF_BAND_CHANNELS);
    expect(UTS_NOTICE_CHANNELS).toEqual(PERSISTED_NOTICE_CHANNELS);
    expect(noticeChannel.enumValues).toEqual(PERSISTED_NOTICE_CHANNELS);
    expect(UTS_NOTICE_CHANNELS.filter(channel => channel !== 'in_app')).toEqual(
      UTS_NOTICE_OUT_OF_BAND_CHANNELS
    );
  });

  it('derives the terminal outcome set and sent marker from the canonical outcomes', () => {
    expect(UTS_NOTICE_SENT_ATTEMPT_OUTCOME).toBe('sent');
    expect(UTS_NOTICE_RETRYABLE_ATTEMPT_OUTCOME).toBe('retryable_failure');
    expect(UTS_NOTICE_TERMINAL_ATTEMPT_OUTCOMES).toEqual(
      UTS_NOTICE_ATTEMPT_OUTCOMES.filter(
        outcome => outcome !== UTS_NOTICE_RETRYABLE_ATTEMPT_OUTCOME
      )
    );
    expect(UTS_NOTICE_TERMINAL_ATTEMPT_OUTCOMES).not.toContain(
      UTS_NOTICE_RETRYABLE_ATTEMPT_OUTCOME
    );
    expect(UTS_NOTICE_TERMINAL_ATTEMPT_OUTCOMES).toContain(UTS_NOTICE_SENT_ATTEMPT_OUTCOME);
  });

  it('builds every notice round bound from the contract delivery round cap', () => {
    const maxRounds = UTS_NOTICE_DELIVERY_MAX_ROUNDS;
    expect(maxRounds).toBe(3);
    expect(checkSql(notices, 'notices_rounds_check')).toBe(
      `((rounds >= 0) AND (rounds <= ${maxRounds}))`
    );
    expect(checkSql(notices, 'notices_delivery_shape')).toContain(`(rounds < ${maxRounds})`);
    expect(checkSql(noticeAttempts, 'notice_attempts_round_check')).toBe(
      `((round >= 1) AND (round <= ${maxRounds}))`
    );
  });

  it('keeps the sign-in provider enum and contract list in the persisted order', () => {
    expect(UTS_SIGN_IN_PROVIDERS).toEqual(PERSISTED_SIGN_IN_PROVIDERS);
    expect(signInProvider.enumValues).toEqual(PERSISTED_SIGN_IN_PROVIDERS);
  });

  it('keeps sign_in plus the shared ticket purposes in the persisted order', () => {
    expect(UTS_TICKET_PURPOSES).toEqual(PERSISTED_TICKET_PURPOSES.slice(1));
    expect(ticketPurpose.enumValues).toEqual(PERSISTED_TICKET_PURPOSES);
  });
});
