import Mailgun from 'mailgun.js';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import FormData from 'form-data';
import { MAILGUN_DOMAIN } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { writeEmailToLocalOutbox } from '@kilocode/web-shared/lib/email-local-outbox';
import { captureMessage } from '@sentry/nextjs';

const mailgun = new Mailgun(FormData);

type MailgunClient = ReturnType<typeof mailgun.client>;

/**
 * Clients by `(key, timeout)`: construction is per-send bookkeeping with no
 * per-message state, so one client serves every send that shares a key and
 * timeout on this instance.
 */
const mailgunClients = new Map<string, MailgunClient>();

function getMailgunClient(key: string, timeout: number | undefined): MailgunClient {
  const cacheKey = `${timeout ?? ''}\0${key}`;
  let client = mailgunClients.get(cacheKey);
  if (client === undefined) {
    client = mailgun.client({
      username: 'api',
      key,
      ...(timeout !== undefined ? { timeout } : {}),
    });
    mailgunClients.set(cacheKey, client);
  }
  return client;
}

type OutboundEmailParams = {
  to: string;
  subject: string;
  html: string;
  replyTo?: string;
  category?: string;
  marketingTag?: 'marketing';
};

function isAutomatedTest(): boolean {
  return process.env.NODE_ENV === 'test' || !!process.env.IS_IN_AUTOMATED_TEST;
}

export async function sendViaMailgun(params: OutboundEmailParams): Promise<boolean> {
  const category = params.category ?? 'uncategorized';
  const targetEnvironment = process.env.VERCEL_TARGET_ENV;

  if (isAutomatedTest()) {
    // Browser end-to-end tests read emailed codes from the local outbox. The
    // opt-in never applies on Vercel, where every automated-test email stays
    // suppressed.
    if (
      process.env.LOCAL_EMAIL_OUTBOX_IN_AUTOMATED_TEST === '1' &&
      !targetEnvironment &&
      !process.env.VERCEL_ENV
    ) {
      const outboxFile = await writeEmailToLocalOutbox(params);
      console.info('[email_service] Captured automated-test email locally', {
        category,
        outboxFile,
      });
      return true;
    }
    console.info('[email_service] Suppressed outbound email', {
      targetEnvironment,
      category,
    });
    return true;
  }

  if (!targetEnvironment) {
    if (process.env.NODE_ENV === 'production') {
      const message = 'VERCEL_TARGET_ENV is required for production email delivery';
      console.error(message, { category });
      captureMessage(message, { level: 'error', tags: { source: 'email_service' } });
      return false;
    }

    const outboxFile = await writeEmailToLocalOutbox(params);
    console.info('[email_service] Captured outbound email locally', { category, outboxFile });
    return true;
  }

  if (targetEnvironment !== 'production') {
    console.info('[email_service] Suppressed outbound email', {
      targetEnvironment,
      category,
    });
    return true;
  }

  const to = params.to;
  const subject = params.subject;
  const replyTo = params.replyTo;
  const key = MAILGUN_DOMAIN
    ? await readServerSecret('MAILGUN_API_KEY').catch(() => {
        throw new Error('Mailgun API key is unavailable');
      })
    : '';
  if (!key || !MAILGUN_DOMAIN) {
    const message = 'MAILGUN_API_KEY/MAILGUN_DOMAIN not set — cannot send email via Mailgun';
    console.warn(message);
    captureMessage(message, { level: 'warning', tags: { source: 'email_service' } });
    return false;
  }

  const client = getMailgunClient(key, params.marketingTag ? 30_000 : undefined);
  await client.messages.create(MAILGUN_DOMAIN, {
    from: 'Kilo Code <hi@app.kilocode.ai>',
    'h:Reply-To': replyTo ?? SUPPORT_EMAIL,
    to,
    subject,
    html: params.html,
    ...(params.marketingTag ? { 'o:tag': params.marketingTag } : { 'o:tracking-clicks': 'no' }),
  });

  return true;
}
