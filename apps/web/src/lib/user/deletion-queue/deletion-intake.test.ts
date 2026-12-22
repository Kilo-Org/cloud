import {
  classifyProtectedIdentity,
  deletionEmailsEqual,
  DeletionRefusalCode,
  isBlockedDeletionTargetEmail,
  isInternalOrRelayEmail,
  normalizeDeletionEmail,
  parsePylonTicket,
  previewDeletionTargets,
} from '@/lib/user/deletion-queue/deletion-intake';

describe('deletion intake', () => {
  it('normalizes email without plus or gmail-dot aliasing', () => {
    expect(normalizeDeletionEmail('  User.Name+tag@Gmail.com ')).toBe('user.name+tag@gmail.com');
  });

  it('compares provider emails case-insensitively', () => {
    expect(deletionEmailsEqual('User@Example.com', 'user@example.com')).toBe(true);
    expect(deletionEmailsEqual('  User@Example.com  ', 'user@example.com')).toBe(true);
    expect(deletionEmailsEqual('User@Example.com', 'other@example.com')).toBe(false);
  });

  it('rejects malformed and duplicate emails and accepts a ticket', () => {
    const result = previewDeletionTargets([
      { email: 'not-an-email', pylonTicket: '#12' },
      { email: 'ok@example.com', pylonTicket: '#99' },
      { email: 'ok@example.com' },
      { email: 'staff@kilocode.ai' },
    ]);
    expect(result.rejected.map(entry => entry.code)).toEqual([
      DeletionRefusalCode.MalformedEmail,
      DeletionRefusalCode.DuplicateEntry,
    ]);
    expect(result.accepted).toEqual([
      { ok: true, email: 'ok@example.com', pylonTicket: '#99' },
      { ok: true, email: 'staff@kilocode.ai', pylonTicket: null },
    ]);
  });

  it('does not apply plus aliasing when previewing', () => {
    const result = previewDeletionTargets([
      { email: 'user+one@example.com' },
      { email: 'user+two@example.com' },
    ]);
    expect(result.accepted).toHaveLength(2);
  });

  it('classifies bot and self targets, and allows other staff or admins', () => {
    expect(
      classifyProtectedIdentity({
        email: 'person@example.com',
        user: {
          id: 'admin-1',
          is_admin: true,
          is_super_admin: false,
          is_bot: false,
          hosted_domain: '@@personal@@',
          google_user_email: 'person@example.com',
        },
      })
    ).toBeNull();
    expect(
      classifyProtectedIdentity({
        email: 'bot@example.com',
        user: {
          id: 'bot-1',
          is_admin: false,
          is_super_admin: false,
          is_bot: true,
          hosted_domain: '@@personal@@',
          google_user_email: 'bot@example.com',
        },
      })
    ).toBe(DeletionRefusalCode.ProtectedBot);
    expect(
      classifyProtectedIdentity({
        email: 'worker@kilocode.ai',
        user: {
          id: 'staff-1',
          is_admin: false,
          is_super_admin: false,
          is_bot: false,
          hosted_domain: 'kilocode.ai',
          google_user_email: 'worker@kilocode.ai',
        },
        actor: { id: 'admin-1', email: 'admin@kilocode.ai' },
      })
    ).toBeNull();
    expect(
      classifyProtectedIdentity({
        email: 'admin@kilocode.ai',
        user: {
          id: 'admin-1',
          is_admin: true,
          is_super_admin: false,
          is_bot: false,
          hosted_domain: 'kilocode.ai',
          google_user_email: 'admin@kilocode.ai',
        },
        actor: { id: 'admin-1', email: 'admin@kilocode.ai' },
      })
    ).toBe(DeletionRefusalCode.ProtectedSelf);
    expect(
      classifyProtectedIdentity({
        email: 'admin@kilocode.ai',
        user: {
          id: 'admin-1',
          is_admin: true,
          is_super_admin: false,
          is_bot: false,
          hosted_domain: 'kilocode.ai',
          google_user_email: 'admin@kilocode.ai',
        },
        actor: { id: 'admin-1', email: 'admin@kilocode.ai' },
        allowSelf: true,
      })
    ).toBeNull();
  });

  it('refuses superadmin targets including when allowSelf is true', () => {
    const superadmin = {
      id: 'super-1',
      is_admin: true,
      is_super_admin: true,
      is_bot: false,
      hosted_domain: '@@personal@@',
      google_user_email: 'super@example.com',
    };
    expect(
      classifyProtectedIdentity({
        email: 'super@example.com',
        user: superadmin,
        actor: { id: 'admin-1', email: 'admin@kilocode.ai' },
      })
    ).toBe(DeletionRefusalCode.ProtectedAdmin);
    expect(
      classifyProtectedIdentity({
        email: 'super@example.com',
        user: superadmin,
        actor: { id: 'admin-1', email: 'admin@kilocode.ai' },
        allowSelf: true,
      })
    ).toBe(DeletionRefusalCode.ProtectedAdmin);
    expect(
      classifyProtectedIdentity({
        email: 'super@example.com',
        user: superadmin,
        actor: { id: 'super-1', email: 'super@example.com' },
      })
    ).toBe(DeletionRefusalCode.ProtectedSelf);
  });

  it('accepts a ticket-only entry for later Pylon resolution', () => {
    const result = previewDeletionTargets([{ pylonTicket: '#9999' }]);
    expect(result.accepted).toEqual([{ ok: true, email: '', pylonTicket: '#9999' }]);
    expect(result.rejected).toEqual([]);
  });

  it('rejects the same Pylon ticket twice in one batch', () => {
    const result = previewDeletionTargets([
      { email: 'one@example.com', pylonTicket: '#99' },
      { email: 'two@example.com', pylonTicket: '99' },
    ]);
    expect(result.accepted).toEqual([{ ok: true, email: 'one@example.com', pylonTicket: '#99' }]);
    expect(result.rejected).toEqual([
      {
        ok: false,
        email: 'two@example.com',
        pylonTicket: '99',
        code: DeletionRefusalCode.DuplicateEntry,
      },
    ]);
  });

  it('rejects malformed pylon tickets', () => {
    expect(parsePylonTicket('bad ticket with spaces')).toBe(DeletionRefusalCode.MalformedTicket);
    expect(parsePylonTicket('#12345')).toBe('#12345');
    expect(parsePylonTicket('')).toBeNull();
  });

  it('only treats genuine Pylon relay domains as relay addresses', () => {
    const relayDomain = ['service', 'usepylon', 'com'].join('.');
    expect(isInternalOrRelayEmail(`${relayDomain}@attacker.com`)).toBe(false);
    expect(isInternalOrRelayEmail(`user@${relayDomain}.attacker.com`)).toBe(false);
    expect(isBlockedDeletionTargetEmail(`${relayDomain}@attacker.com`)).toBe(false);
    expect(isBlockedDeletionTargetEmail(`user@${relayDomain}.attacker.com`)).toBe(false);
    expect(isInternalOrRelayEmail(`user@${relayDomain}`)).toBe(true);
    expect(isInternalOrRelayEmail(`user@mail.${relayDomain}`)).toBe(true);
  });

  it('refuses support relay emails and allows staff domains', () => {
    const result = previewDeletionTargets([
      { email: 'hi@app.kilocode.ai' },
      { email: 'user@service.usepylon.com' },
      { email: 'user@mail.service.usepylon.com' },
      { email: 'cx@kilo.ai' },
      { email: 'staff@kilocode.ai' },
    ]);
    expect(result.rejected).toEqual([
      {
        ok: false,
        email: 'hi@app.kilocode.ai',
        pylonTicket: null,
        code: DeletionRefusalCode.RelayOrInternalEmail,
      },
      {
        ok: false,
        email: 'user@service.usepylon.com',
        pylonTicket: null,
        code: DeletionRefusalCode.RelayOrInternalEmail,
      },
      {
        ok: false,
        email: 'user@mail.service.usepylon.com',
        pylonTicket: null,
        code: DeletionRefusalCode.RelayOrInternalEmail,
      },
    ]);
    expect(result.accepted).toEqual([
      { ok: true, email: 'cx@kilo.ai', pylonTicket: null },
      { ok: true, email: 'staff@kilocode.ai', pylonTicket: null },
    ]);
  });
});
