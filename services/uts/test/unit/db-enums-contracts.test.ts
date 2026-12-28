import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  UTS_ATTESTATION_TYPES,
  UTS_KEYLESS_ATTESTATION_TYPES,
  UTS_NOTICE_ATTEMPT_OUTCOMES,
  UTS_NOTICE_DELIVERY_STATES,
  UTS_NOTICE_KINDS,
  UTS_SIGN_IN_PROVIDERS,
  UTS_TICKET_PURPOSES,
  isKeylessAttestationType,
} from '@kilocode/uts-contracts';
import {
  attestationType,
  codeAttestations,
  noticeAttemptOutcome,
  noticeDelivery,
  noticeKind,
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

describe('database enums derive from shared contracts', () => {
  it('keeps the attestation type enum and contract list in the persisted order', () => {
    expect(UTS_ATTESTATION_TYPES).toEqual(PERSISTED_ATTESTATION_TYPES);
    expect(attestationType.enumValues).toEqual(PERSISTED_ATTESTATION_TYPES);
  });

  it('derives keyless attestation types and the persisted key-shape check from the contract', () => {
    expect(UTS_KEYLESS_ATTESTATION_TYPES).toEqual(['play_integrity', 'e2e_ed25519']);
    for (const type of UTS_ATTESTATION_TYPES) {
      expect(isKeylessAttestationType(type)).toBe(
        type === 'play_integrity' || type === 'e2e_ed25519'
      );
    }
    const check = getTableConfig(codeAttestations).checks.find(
      entry => entry.name === 'code_attestations_key_shape'
    );
    if (!check) throw new Error('missing check code_attestations_key_shape');
    expect(new PgDialect().sqlToQuery(check.value).sql).toBe(
      "\nCASE\n    WHEN (attestation_type IS NULL) THEN (key_id IS NULL)\n    ELSE ((attestation_type = ANY (ARRAY['play_integrity'::uts.attestation_type, 'e2e_ed25519'::uts.attestation_type])) = (key_id IS NULL))\nEND"
    );
  });

  it('keeps the notice kind, attempt outcome, and delivery enums in the persisted order', () => {
    expect(UTS_NOTICE_KINDS).toEqual(PERSISTED_NOTICE_KINDS);
    expect(noticeKind.enumValues).toEqual(PERSISTED_NOTICE_KINDS);
    expect(UTS_NOTICE_ATTEMPT_OUTCOMES).toEqual(PERSISTED_NOTICE_ATTEMPT_OUTCOMES);
    expect(noticeAttemptOutcome.enumValues).toEqual(PERSISTED_NOTICE_ATTEMPT_OUTCOMES);
    expect(UTS_NOTICE_DELIVERY_STATES).toEqual(PERSISTED_NOTICE_DELIVERY_STATES);
    expect(noticeDelivery.enumValues).toEqual(PERSISTED_NOTICE_DELIVERY_STATES);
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
