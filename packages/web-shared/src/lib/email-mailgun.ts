import Mailgun from 'mailgun.js';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import FormData from 'form-data';
import * as z from 'zod';
import { MAILGUN_DOMAIN } from '@kilocode/web-shared/lib/config.server';
import { readOptionalServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { writeEmailToLocalOutbox } from '@kilocode/web-shared/lib/email-local-outbox';
import { captureMessage } from '@sentry/nextjs';

const mailgun = new Mailgun(FormData);

const stagingSinkSchema = z
  .email()
  .refine(email => email.slice(email.lastIndexOf('@') + 1).toLowerCase() === 'kilocode.ai');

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

function getStagingSink(): string {
  const result = stagingSinkSchema.safeParse(process.env.STAGING_EMAIL_REDIRECT_TO?.trim());
  if (!result.success) {
    throw new Error(
      'STAGING_EMAIL_REDIRECT_TO must contain exactly one valid @kilocode.ai email address'
    );
  }
  return result.data;
}

export function getEmailVerificationRecipient(intendedRecipient: string): string | null {
  if (isAutomatedTest() || process.env.VERCEL_TARGET_ENV === 'production') {
    return intendedRecipient;
  }
  if (process.env.VERCEL_TARGET_ENV === 'staging') return getStagingSink();
  return null;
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

  if (targetEnvironment !== 'production' && targetEnvironment !== 'staging') {
    console.info('[email_service] Suppressed outbound email', {
      targetEnvironment,
      category,
    });
    return true;
  }

  let to = params.to;
  let subject = params.subject;
  let replyTo = params.replyTo;

  if (targetEnvironment === 'staging') {
    const sink = getStagingSink();
    to = sink;
    subject = `[STAGING to: ${params.to.replace(/[\r\n]+/g, ' ')}] ${params.subject}`;
    replyTo = sink;
  }

  // Unset means Mailgun is not configured: the send is skipped below, as before.
  const mailgunApiKey = await readOptionalServerSecret('MAILGUN_API_KEY');
  if (!mailgunApiKey || !MAILGUN_DOMAIN) {
    const message = 'MAILGUN_API_KEY/MAILGUN_DOMAIN not set — cannot send email via Mailgun';
    console.warn(message);
    captureMessage(message, { level: 'warning', tags: { source: 'email_service' } });
    return false;
  }

  const client = mailgun.client({
    username: 'api',
    key: mailgunApiKey,
    ...(params.marketingTag ? { timeout: 30_000 } : {}),
  });
  await client.messages.create(MAILGUN_DOMAIN, {
    from: 'Kilo Code <hi@app.kilocode.ai>',
    'h:Reply-To': replyTo ?? SUPPORT_EMAIL,
    to,
    subject,
    html: params.html,
    ...(params.marketingTag ? { 'o:tag': params.marketingTag } : {}),
  });

  if (targetEnvironment === 'staging') {
    console.info('[email_service] Redirected outbound email to staging sink', { category });
  }
  return true;
}
