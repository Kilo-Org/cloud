import {
  hasUntrustedMailboxProof,
  hasVerifiedPrimaryAddress,
  mailboxEnrollment,
  type MailboxMethod,
} from './verified-address';

const mailbox = 'person@gmail.com';
const row = (provider: MailboxMethod['provider'], email = 'other@example.net'): MailboxMethod => ({
  provider,
  email,
  hosted_domain: null,
  provider_account_id: `${provider}-subject`,
  uts_import_proof: null,
});

describe('mailboxEnrollment', () => {
  it('lets an account without methods enroll its mailbox', () => {
    expect(mailboxEnrollment(mailbox, [])).toEqual({ kind: 'enrollable' });
  });

  it('lets an account enroll when a method verified its primary address', () => {
    expect(mailboxEnrollment(mailbox, [row('linkedin'), row('google', mailbox)])).toEqual({
      kind: 'enrollable',
    });
  });

  it('names the OAuth providers in contract order, mapping Claude and dropping the rest', () => {
    expect(
      mailboxEnrollment(mailbox, [
        row('linkedin'),
        row('email'),
        row('claude'),
        row('workos'),
        row('github'),
        row('linkedin'),
        row('fake-login'),
      ])
    ).toEqual({ kind: 'step_up', providers: ['anthropic', 'github', 'linkedin'] });
  });

  it('answers a step without providers when the account holds no OAuth method', () => {
    expect(mailboxEnrollment(mailbox, [row('email')])).toEqual({ kind: 'step_up', providers: [] });
  });

  it('does not count a method whose import proof names a different address', () => {
    const proven = {
      ...row('google', mailbox),
      uts_import_proof: {
        provider: 'google',
        providerAccountId: 'google-subject',
        subject: 'google-subject',
        issuer: 'https://accounts.google.com',
        clientId: 'client',
        googleHostedDomain: null,
        verifiedEmail: 'someone-else@example.com',
        observedAt: new Date().toISOString(),
        sourceEnvironment: 'development',
      },
    };
    expect(mailboxEnrollment(mailbox, [proven])).toEqual({
      kind: 'step_up',
      providers: ['google'],
    });
  });
});

describe('hasVerifiedPrimaryAddress', () => {
  const observedAt = '2026-01-01T00:00:00.000Z';
  const proof = (overrides: Record<string, unknown> = {}) => ({
    provider: 'anaconda',
    providerAccountId: 'anaconda-subject',
    subject: 'anaconda-subject',
    issuer: 'https://example.com',
    clientId: 'client',
    verifiedEmail: mailbox,
    observedAt,
    sourceEnvironment: 'production',
    ...overrides,
  });
  const method = (overrides: Partial<MailboxMethod> = {}): MailboxMethod => ({
    provider: 'anaconda',
    email: mailbox,
    hosted_domain: null,
    provider_account_id: 'anaconda-subject',
    uts_import_proof: null,
    ...overrides,
  });

  it('keeps accepting a legacy proofless verified method', () => {
    expect(hasVerifiedPrimaryAddress(mailbox, [method()])).toBe(true);
  });

  it('fails closed on malformed or mismatched proof observations', () => {
    for (const invalid of [
      { observedAt, sourceEnvironment: 'production' },
      'not-json',
      proof({ providerAccountId: 'other-subject' }),
      proof({ verifiedEmail: 'someone-else@example.com' }),
    ]) {
      expect(
        hasVerifiedPrimaryAddress(mailbox, [method({ uts_import_proof: invalid as never })])
      ).toBe(false);
    }
  });

  it('rejects a non-production proof when serving production', () => {
    const staging = method({
      uts_import_proof: proof({ sourceEnvironment: 'staging' }) as never,
    });
    expect(hasVerifiedPrimaryAddress(mailbox, [staging])).toBe(true);
    expect(hasVerifiedPrimaryAddress(mailbox, [staging], { servingProduction: true })).toBe(false);
  });

  it('rejects a method withdrawn by an unresolved handoff receipt', () => {
    const receiptAt = '2026-01-01T00:05:00.000Z';
    const receipts = [{ provider: 'anaconda', providerAccountId: 'anaconda-subject', receiptAt }];
    expect(hasVerifiedPrimaryAddress(mailbox, [method()], { handoffReceipts: receipts })).toBe(
      false
    );
  });
});

describe('hasProvenPrimaryAddress and mailbox proof quarantine', () => {
  const observedAt = '2026-01-01T00:00:00.000Z';
  const proof = (overrides: Record<string, unknown> = {}) => ({
    provider: 'github',
    providerAccountId: 'github-subject',
    subject: 'github-subject',
    issuer: 'https://github.com/login/oauth',
    clientId: 'client',
    verifiedEmail: mailbox,
    observedAt,
    sourceEnvironment: 'production',
    ...overrides,
  });
  const method = (overrides: Partial<MailboxMethod> = {}): MailboxMethod => ({
    provider: 'github',
    email: mailbox,
    hosted_domain: null,
    provider_account_id: 'github-subject',
    uts_import_proof: null,
    ...overrides,
  });

  it('does not fail open on receipt-only or malformed proof observations', () => {
    for (const invalid of [
      { observedAt, sourceEnvironment: 'production' },
      'not-json',
      { ...proof(), providerAccountId: 'other-subject' },
      { ...proof(), provider: 'google', googleHostedDomain: null },
    ]) {
      expect(mailboxEnrollment(mailbox, [method({ uts_import_proof: invalid as never })])).toEqual({
        kind: 'step_up',
        providers: ['github'],
      });
    }
  });

  it('accepts a complete proof and rejects a non-production proof when serving production', () => {
    const production = method({ uts_import_proof: proof() as never });
    expect(mailboxEnrollment(mailbox, [production])).toEqual({ kind: 'enrollable' });
    expect(mailboxEnrollment(mailbox, [production], { servingProduction: true })).toEqual({
      kind: 'enrollable',
    });

    const staging = method({
      uts_import_proof: proof({ sourceEnvironment: 'staging' }) as never,
    });
    expect(mailboxEnrollment(mailbox, [staging])).toEqual({ kind: 'enrollable' });
    expect(mailboxEnrollment(mailbox, [staging], { servingProduction: true })).toEqual({
      kind: 'step_up',
      providers: ['github'],
    });
  });

  it('rejects a Google proof without authoritative hosted-domain evidence', () => {
    const google = method({
      provider: 'google',
      email: 'person@example.com',
      uts_import_proof: proof({
        provider: 'google',
        verifiedEmail: 'person@example.com',
        googleHostedDomain: null,
      }) as never,
    });
    expect(mailboxEnrollment('person@example.com', [google])).toEqual({
      kind: 'step_up',
      providers: ['google'],
    });
    const workspace = {
      ...google,
      uts_import_proof: proof({
        provider: 'google',
        verifiedEmail: 'person@example.com',
        googleHostedDomain: 'corp.example',
      }) as never,
    };
    expect(mailboxEnrollment('person@example.com', [workspace])).toEqual({
      kind: 'enrollable',
    });
  });

  it('reports stored proofs and withdrawn proofless methods as untrusted', () => {
    const receiptAt = '2026-01-01T00:05:00.000Z';
    const receipts = [{ provider: 'github', providerAccountId: 'github-subject', receiptAt }];
    expect(hasUntrustedMailboxProof(mailbox, [method()])).toBe(false);
    expect(hasUntrustedMailboxProof(mailbox, [method()], { handoffReceipts: receipts })).toBe(true);
    expect(
      hasUntrustedMailboxProof(mailbox, [
        method({ uts_import_proof: { observedAt, sourceEnvironment: 'production' } as never }),
      ])
    ).toBe(true);
    expect(
      hasUntrustedMailboxProof(mailbox, [
        method({ uts_import_proof: proof({ providerAccountId: 'other-subject' }) as never }),
      ])
    ).toBe(true);
    expect(
      hasUntrustedMailboxProof(mailbox, [method({ uts_import_proof: proof() as never })])
    ).toBe(false);
  });

  it('withdraws a legacy method while a handoff receipt is unresolved unless a newer proof supersedes it', () => {
    const receiptAt = '2026-01-01T00:05:00.000Z';
    const receipts = [{ provider: 'github', providerAccountId: 'github-subject', receiptAt }];
    expect(mailboxEnrollment(mailbox, [method()], { handoffReceipts: receipts })).toEqual({
      kind: 'step_up',
      providers: ['github'],
    });

    const withinWindow = method({
      uts_import_proof: proof({ observedAt: '2026-01-01T00:05:10.000Z' }) as never,
    });
    expect(mailboxEnrollment(mailbox, [withinWindow], { handoffReceipts: receipts })).toEqual({
      kind: 'step_up',
      providers: ['github'],
    });

    const superseding = method({
      uts_import_proof: proof({ observedAt: '2026-01-01T00:05:10.001Z' }) as never,
    });
    expect(mailboxEnrollment(mailbox, [superseding], { handoffReceipts: receipts })).toEqual({
      kind: 'enrollable',
    });

    const unordered = [{ ...receipts[0], receiptAt: 'not-a-date' }];
    expect(mailboxEnrollment(mailbox, [superseding], { handoffReceipts: unordered })).toEqual({
      kind: 'step_up',
      providers: ['github'],
    });
  });
});
