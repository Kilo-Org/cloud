import { mailboxEnrollment, type MailboxMethod } from './verified-address';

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
