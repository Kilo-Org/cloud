const writeEmailToLocalOutboxMock = jest.fn<Promise<string>, [unknown]>(
  async () => '/repo/dev/logs/emails/message.html'
);
const captureMessageMock = jest.fn();

jest.mock('mailgun.js', () =>
  jest.fn().mockImplementation(() => ({
    client: jest.fn(() => ({
      messages: { create: jest.fn(async () => ({})) },
    })),
  }))
);
jest.mock('form-data', () => jest.fn());
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  MAILGUN_DOMAIN: 'mail.example.test',
  NEXTAUTH_URL: 'https://app.example.test',
}));
jest.mock('@kilocode/web-shared/lib/email-local-outbox', () => ({
  writeEmailToLocalOutbox: (params: unknown) => writeEmailToLocalOutboxMock(params),
}));
jest.mock('@sentry/nextjs', () => ({
  captureMessage: (...args: unknown[]) => captureMessageMock(...args),
}));
jest.mock('@kilocode/web-shared/lib/email-neverbounce', () => ({
  verifyEmail: jest.fn(async () => true),
}));

import Mailgun from 'mailgun.js';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { sendAccountDeletionCompletedEmail } from '@kilocode/web-shared/lib/email';
import { sendStoreCreditWebTipEmail } from '@kilocode/web-shared/lib/store-credit-web-tip-email';
import { sendAutoRoutingPoolNoticeEmail } from '@kilocode/web-shared/lib/auto-routing-pool-notice-email';
import { verifyEmail } from '@kilocode/web-shared/lib/email-neverbounce';
import {
  getEmailVerificationRecipient,
  sendViaMailgun,
} from '@kilocode/web-shared/lib/email-mailgun';

const mailgunConstructorMock = jest.mocked(Mailgun);
const mailgunInstance = mailgunConstructorMock.mock.results[0]?.value as {
  client: jest.Mock;
};
const mailgunClientMock = mailgunInstance.client;

function latestMessagesCreateMock(): jest.Mock {
  const client = mailgunClientMock.mock.results.at(-1)?.value as {
    messages?: { create?: jest.Mock };
  };
  if (!client?.messages?.create) throw new Error('Mailgun client was not constructed');
  return client.messages.create;
}

const originalAutomatedTest = process.env.IS_IN_AUTOMATED_TEST;
const originalNodeEnvironment = process.env.NODE_ENV;
const originalTargetEnvironment = process.env.VERCEL_TARGET_ENV;
const originalStagingSink = process.env.STAGING_EMAIL_REDIRECT_TO;
const originalVercelEnvironment = process.env.VERCEL_ENV;
const originalAutomatedTestOutbox = process.env.LOCAL_EMAIL_OUTBOX_IN_AUTOMATED_TEST;
const originalMailgunKey = process.env.MAILGUN_API_KEY;

function restoreEnvironmentVariable(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

beforeEach(() => {
  delete process.env.IS_IN_AUTOMATED_TEST;
  process.env.MAILGUN_API_KEY = 'test-mailgun-key';
});

afterEach(() => {
  restoreEnvironmentVariable('IS_IN_AUTOMATED_TEST', originalAutomatedTest);
  restoreEnvironmentVariable('NODE_ENV', originalNodeEnvironment);
  restoreEnvironmentVariable('VERCEL_TARGET_ENV', originalTargetEnvironment);
  restoreEnvironmentVariable('STAGING_EMAIL_REDIRECT_TO', originalStagingSink);
  restoreEnvironmentVariable('VERCEL_ENV', originalVercelEnvironment);
  restoreEnvironmentVariable('LOCAL_EMAIL_OUTBOX_IN_AUTOMATED_TEST', originalAutomatedTestOutbox);
  restoreEnvironmentVariable('MAILGUN_API_KEY', originalMailgunKey);
  globalThis.__kilocodeServerSecretRead = undefined;
  jest.restoreAllMocks();
  mailgunClientMock.mockClear();
  writeEmailToLocalOutboxMock.mockClear();
  captureMessageMock.mockClear();
});

const message = {
  to: 'customer@example.com',
  subject: 'Transactional message',
  html: '<p>Hello</p>',
  replyTo: 'customer@example.com',
  category: 'testTemplate',
};

describe('Mailgun email boundary', () => {
  it('defaults production Reply-To to support without changing the sender', async () => {
    restoreEnvironmentVariable('NODE_ENV', 'production');
    process.env.VERCEL_TARGET_ENV = 'production';

    await expect(sendViaMailgun({ ...message, replyTo: undefined })).resolves.toBe(true);

    expect(latestMessagesCreateMock()).toHaveBeenCalledWith(
      'mail.example.test',
      expect.objectContaining({
        from: 'Kilo Code <hi@app.kilocode.ai>',
        'h:Reply-To': 'hi@kilo.ai',
      })
    );
  });

  it('delivers the original message in the production target', async () => {
    restoreEnvironmentVariable('NODE_ENV', 'production');
    process.env.VERCEL_TARGET_ENV = 'production';
    const key = '  synthetic+key%:/=  ';
    process.env.MAILGUN_API_KEY = key;

    expect(getEmailVerificationRecipient(message.to)).toBe(message.to);
    await expect(sendViaMailgun(message)).resolves.toBe(true);
    expect(mailgunClientMock).toHaveBeenCalledWith({ username: 'api', key });

    expect(latestMessagesCreateMock()).toHaveBeenCalledWith('mail.example.test', {
      from: 'Kilo Code <hi@app.kilocode.ai>',
      'h:Reply-To': 'customer@example.com',
      to: 'customer@example.com',
      subject: 'Transactional message',
      html: '<p>Hello</p>',
    });
  });

  it('uses the exact selected credential, not the environment key', async () => {
    restoreEnvironmentVariable('NODE_ENV', 'production');
    process.env.VERCEL_TARGET_ENV = 'production';
    const read = jest.fn(async () => ' selected-key ');
    installServerSecretRead(Object.assign(read, { fromSts: () => true }));

    await expect(sendViaMailgun(message)).resolves.toBe(true);
    expect(read).toHaveBeenCalledWith('MAILGUN_API_KEY', '');
    expect(mailgunClientMock).toHaveBeenCalledWith({ username: 'api', key: ' selected-key ' });
  });

  it.each(['denied', 'blank'])('fails closed when the selected key is %s', async failure => {
    restoreEnvironmentVariable('NODE_ENV', 'production');
    process.env.VERCEL_TARGET_ENV = 'production';
    const read = jest.fn(async () => {
      if (failure === 'denied') throw new Error('provider diagnostics must not escape');
      return ' \t';
    });
    installServerSecretRead(Object.assign(read, { fromSts: () => true }));

    await expect(sendViaMailgun(message)).rejects.toThrow(/^Mailgun API key is unavailable$/);
    expect(read).toHaveBeenCalledWith('MAILGUN_API_KEY', '');
    expect(mailgunClientMock).not.toHaveBeenCalled();
  });

  it('returns a configuration failure when the unselected environment key is unset', async () => {
    restoreEnvironmentVariable('NODE_ENV', 'production');
    process.env.VERCEL_TARGET_ENV = 'production';
    delete process.env.MAILGUN_API_KEY;

    await expect(sendViaMailgun(message)).resolves.toBe(false);
    expect(mailgunClientMock).not.toHaveBeenCalled();
  });

  it('does not access the legacy key when selected by STS', async () => {
    const readEnv = jest.fn(() => 'legacy-mailgun-key');
    jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      get MAILGUN_API_KEY() {
        return readEnv();
      },
    });
    const read = jest.fn(async (_name: string, _envValue: string) => 'sts-mailgun-key');
    installServerSecretRead(
      Object.assign(read, { fromSts: (name: string) => name === 'MAILGUN_API_KEY' })
    );

    await expect(sendViaMailgun(message)).resolves.toBe(true);
    expect(mailgunClientMock).toHaveBeenCalledWith({ username: 'api', key: 'sts-mailgun-key' });
    expect(read).toHaveBeenCalledWith('MAILGUN_API_KEY', '');
    expect(readEnv).not.toHaveBeenCalled();
  });

  it('scopes marketing suppression to marketing messages, not receipts', async () => {
    restoreEnvironmentVariable('NODE_ENV', 'production');
    process.env.VERCEL_TARGET_ENV = 'production';

    await sendStoreCreditWebTipEmail(message.to);
    expect(latestMessagesCreateMock()).toHaveBeenCalledWith(
      'mail.example.test',
      expect.objectContaining({ 'o:tag': 'marketing' })
    );

    await sendAccountDeletionCompletedEmail(message.to);
    const transactionalMessage = latestMessagesCreateMock().mock.calls[0][1];
    expect(transactionalMessage).not.toHaveProperty('o:tag');
  });

  it('renders the pool notice through the real mail boundary without bypassing provider suppressions', async () => {
    restoreEnvironmentVariable('NODE_ENV', 'production');
    process.env.VERCEL_TARGET_ENV = 'production';
    jest.mocked(verifyEmail).mockClear();

    await expect(
      sendAutoRoutingPoolNoticeEmail({
        to: message.to,
        cutoverAt: '2099-11-01T12:00:00.000Z',
        routers: [
          { id: 'personal', modelId: 'kilo-auto/custom/efficient', organization: null },
          {
            id: 'organization',
            modelId: 'kilo-auto/custom/org/efficient',
            organization: { id: 'org-id', name: '<img src=x onerror=alert(1)>' },
          },
        ],
      })
    ).resolves.toEqual({ sent: true });

    expect(verifyEmail).toHaveBeenCalledWith(message.to, { suppressDiagnostics: true });
    const payload = latestMessagesCreateMock().mock.calls[0][1] as {
      html: string;
      subject: string;
    };
    expect(payload.html).toContain('kilo-auto/custom/efficient');
    expect(payload.html).toContain('kilo-auto/custom/org/efficient');
    expect(payload.html).toContain('Sunday, November 1, 2099 at 12:00 UTC');
    expect(payload.subject).toBe(
      'Change Required: Your Auto model pool has a new model ID on November 1st, 2099'
    );
    expect(payload.html).toContain('href="https://app.example.test/profile"');
    expect(payload.html).toContain(
      'href="https://app.example.test/organizations/org-id/providers-and-models"'
    );
    expect(payload.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(payload.html).not.toContain('<img src=x');
    expect(payload.html).not.toMatch(/\\{\\{/);
    expect(latestMessagesCreateMock()).toHaveBeenCalledWith('mail.example.test', {
      from: 'Kilo Code <hi@app.kilocode.ai>',
      'h:Reply-To': 'hi@kilo.ai',
      to: message.to,
      subject: payload.subject,
      html: payload.html,
    });
  });

  it('does not hand a NeverBounce-rejected pool notice to Mailgun', async () => {
    restoreEnvironmentVariable('NODE_ENV', 'production');
    process.env.VERCEL_TARGET_ENV = 'production';
    jest.mocked(verifyEmail).mockResolvedValueOnce(false);
    await expect(
      sendAutoRoutingPoolNoticeEmail({
        to: message.to,
        cutoverAt: '2099-11-01T12:00:00.000Z',
        routers: [{ id: 'personal', modelId: 'kilo-auto/custom/efficient', organization: null }],
      })
    ).resolves.toEqual({ sent: false, reason: 'neverbounce_rejected' });
    expect(mailgunClientMock).not.toHaveBeenCalled();
  });

  it('never gives Mailgun the external staging recipient or Reply-To', async () => {
    restoreEnvironmentVariable('NODE_ENV', 'production');
    process.env.VERCEL_TARGET_ENV = 'staging';
    process.env.STAGING_EMAIL_REDIRECT_TO = 'staging-email@kilocode.ai';

    expect(getEmailVerificationRecipient(message.to)).toBe('staging-email@kilocode.ai');
    await expect(sendViaMailgun(message)).resolves.toBe(true);

    expect(latestMessagesCreateMock()).toHaveBeenCalledWith('mail.example.test', {
      from: 'Kilo Code <hi@app.kilocode.ai>',
      'h:Reply-To': 'staging-email@kilocode.ai',
      to: 'staging-email@kilocode.ai',
      subject: '[STAGING to: customer@example.com] Transactional message',
      html: '<p>Hello</p>',
    });
  });

  it.each([
    undefined,
    '',
    'staging@example.com',
    'staging@subdomain.kilocode.ai',
    'staging@kilocode.ai.example.com',
    'first@kilocode.ai,second@kilocode.ai',
  ])('fails closed before Mailgun when the staging sink is unsafe: %s', async sink => {
    restoreEnvironmentVariable('NODE_ENV', 'production');
    process.env.VERCEL_TARGET_ENV = 'staging';
    restoreEnvironmentVariable('STAGING_EMAIL_REDIRECT_TO', sink);

    await expect(sendViaMailgun(message)).rejects.toThrow('STAGING_EMAIL_REDIRECT_TO');
    expect(mailgunClientMock).not.toHaveBeenCalled();
  });

  it('removes line breaks from the intended recipient in the staging subject', async () => {
    restoreEnvironmentVariable('NODE_ENV', 'production');
    process.env.VERCEL_TARGET_ENV = 'staging';
    process.env.STAGING_EMAIL_REDIRECT_TO = 'staging-email@kilocode.ai';

    await sendViaMailgun({
      ...message,
      to: 'customer@example.com\r\nBcc: victim@example.com',
    });

    expect(latestMessagesCreateMock()).toHaveBeenCalledWith(
      'mail.example.test',
      expect.objectContaining({
        subject: '[STAGING to: customer@example.com Bcc: victim@example.com] Transactional message',
      })
    );
  });

  it('captures local messages without constructing a Mailgun client', async () => {
    delete process.env.VERCEL_TARGET_ENV;
    restoreEnvironmentVariable('NODE_ENV', 'development');

    expect(getEmailVerificationRecipient(message.to)).toBeNull();
    await expect(sendViaMailgun(message)).resolves.toBe(true);

    expect(writeEmailToLocalOutboxMock).toHaveBeenCalledWith(message);
    expect(mailgunClientMock).not.toHaveBeenCalled();
  });

  it('suppresses tests even when they inherit the production target', async () => {
    restoreEnvironmentVariable('NODE_ENV', 'test');
    process.env.VERCEL_TARGET_ENV = 'production';

    expect(getEmailVerificationRecipient(message.to)).toBe(message.to);
    await expect(sendViaMailgun(message)).resolves.toBe(true);

    expect(writeEmailToLocalOutboxMock).not.toHaveBeenCalled();
    expect(mailgunClientMock).not.toHaveBeenCalled();
  });

  it('suppresses explicit automated-test deployments in the production target', async () => {
    restoreEnvironmentVariable('IS_IN_AUTOMATED_TEST', '1');
    restoreEnvironmentVariable('NODE_ENV', 'production');
    process.env.VERCEL_TARGET_ENV = 'production';

    await expect(sendViaMailgun(message)).resolves.toBe(true);

    expect(writeEmailToLocalOutboxMock).not.toHaveBeenCalled();
    expect(mailgunClientMock).not.toHaveBeenCalled();
  });

  it('captures automated-test email locally only when the outbox is opted in off Vercel', async () => {
    restoreEnvironmentVariable('IS_IN_AUTOMATED_TEST', '1');
    restoreEnvironmentVariable('NODE_ENV', 'development');
    process.env.LOCAL_EMAIL_OUTBOX_IN_AUTOMATED_TEST = '1';
    delete process.env.VERCEL_TARGET_ENV;
    delete process.env.VERCEL_ENV;

    await expect(sendViaMailgun(message)).resolves.toBe(true);
    expect(writeEmailToLocalOutboxMock).toHaveBeenCalledWith(message);
    expect(mailgunClientMock).not.toHaveBeenCalled();

    writeEmailToLocalOutboxMock.mockClear();
    process.env.VERCEL_ENV = 'preview';
    await expect(sendViaMailgun(message)).resolves.toBe(true);
    delete process.env.VERCEL_ENV;
    process.env.VERCEL_TARGET_ENV = 'production';
    await expect(sendViaMailgun(message)).resolves.toBe(true);
    expect(writeEmailToLocalOutboxMock).not.toHaveBeenCalled();
    expect(mailgunClientMock).not.toHaveBeenCalled();
  });

  it('fails production processes whose Vercel target is missing', async () => {
    restoreEnvironmentVariable('NODE_ENV', 'production');
    delete process.env.VERCEL_TARGET_ENV;

    await expect(sendViaMailgun(message)).resolves.toBe(false);

    expect(writeEmailToLocalOutboxMock).not.toHaveBeenCalled();
    expect(mailgunClientMock).not.toHaveBeenCalled();
    expect(captureMessageMock).toHaveBeenCalledWith(
      'VERCEL_TARGET_ENV is required for production email delivery',
      { level: 'error', tags: { source: 'email_service' } }
    );
  });

  it.each(['preview', 'development', 'qa'])(
    'suppresses %s without calling Mailgun',
    async target => {
      restoreEnvironmentVariable('NODE_ENV', 'production');
      process.env.VERCEL_TARGET_ENV = target;
      const read = jest.fn(async () => 'unneeded');
      installServerSecretRead(Object.assign(read, { fromSts: () => true }));

      expect(getEmailVerificationRecipient(message.to)).toBeNull();
      await expect(sendViaMailgun(message)).resolves.toBe(true);

      expect(writeEmailToLocalOutboxMock).not.toHaveBeenCalled();
      expect(mailgunClientMock).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    }
  );
});
