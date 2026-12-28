import { UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS, UTS_EMAIL_LINK_PATH } from '@kilocode/uts-contracts';
import { errorFields } from '../../audit/maintenance';
import { type EmailBlock, emailHtml } from '../../notices/email-layout';
import type { EmailMessage, EmailTransport } from '../../notices/transports';
import {
  type MailgunEmailResult,
  mailgunEmail,
  mailgunEmailDetailed,
} from '../../notices/transports';
import {
  type MailSettings,
  type RecipientRule,
  type SignInConfig,
  recipientAllowed,
} from '../providers/config';
import type { ProviderSignInAccess, StartEmailInput, StartEmailResult } from '../providers/store';
import type { MailResult, SignInEmail, SignInMailer } from './mailer';
import { type TurnstileCheck, turnstileCheck } from './turnstile';

/**
 * How the email sign-in of one environment sends its mail (design 5.1, 5.3, 5.13):
 *
 * * `mailgun`: the deployed sender. It needs `SIGNIN_EMAIL_HASH_KEY` and the mail settings
 *   (`MailSettings`: Mailgun key, domain and sender, Turnstile site key and secret, and outside
 *   production the recipient allow-list). Every start passes the Turnstile check and the
 *   recipient rule before anything is stored or sent.
 * * `recording`: the development entry's mail port (src/dev.ts), which records each message and
 *   sends nothing, so it needs no Turnstile check. Only an entry that passes a recording mailer
 *   gets it, and the mail settings win when they are set.
 *
 * Without a sender the email sign-in is `off`: not offered, and its routes answer 404. With its
 * vars set and no usable STS bundle it is `unavailable`: not offered, and its routes answer 503.
 */
export type EmailDelivery =
  | {
      kind: 'mailgun';
      mailer: SignInMailer;
      turnstile: TurnstileCheck;
      siteKey: string;
      recipients: RecipientRule;
    }
  | { kind: 'recording'; mailer: SignInMailer };

export type EmailSignIn =
  | { status: 'off' }
  | { status: 'misconfigured'; missing: readonly string[] }
  | { status: 'unavailable' }
  | { status: 'on'; hashKey: Uint8Array; delivery: EmailDelivery };

export async function sendSignInEmail(
  access: ProviderSignInAccess,
  mailer: SignInMailer,
  stored: Extract<StartEmailResult, { outcome: 'stored' }>,
  input: Pick<StartEmailInput, 'email' | 'emailHash' | 'sendLimitHash'> & {
    issuer: string;
    linkToken: string;
    code: string;
    recovery?: true;
  },
  background?: (work: Promise<unknown>) => void
): Promise<MailResult> {
  const sent = await mailer({
    to: input.email,
    link: `${input.issuer}${UTS_EMAIL_LINK_PATH}#t=${input.linkToken}`,
    code: stored.withCode ? input.code : null,
    expiresAt: stored.expiresAt,
    ...(input.recovery ? { recovery: true } : {}),
  });
  // Only a delivered start supersedes the code already in the inbox. If settlement fails,
  // both codes remain valid; do not fail a send the user already received.
  const settled = access(store =>
    store.settleEmailStart({
      emailHash: input.emailHash,
      sendLimitHash: input.sendLimitHash,
      id: stored.id,
      delivered: sent === 'sent',
    })
  ).catch(error =>
    console.error(JSON.stringify({ event: 'uts.signin.mail_settle_failed', ...errorFields(error) }))
  );
  if (background === undefined) await settled;
  else background(settled);
  return sent;
}

/** The platform `fetch`, called through a closure as the runtime expects. */
export const platformFetch: typeof fetch = (input, init) => fetch(input, init);

/** The message limited to the addresses the rule allows, or null when none remain. */
function guardedMessage(rule: RecipientRule, message: EmailMessage): EmailMessage | null {
  if (rule.kind === 'any') return message;
  const to = message.to.filter(address => recipientAllowed(rule, address));
  if (to.length < message.to.length) {
    console.error(
      JSON.stringify({
        event: 'uts.mail.recipient_refused',
        refused: message.to.length - to.length,
      })
    );
  }
  return to.length === 0 ? null : { ...message, to };
}

/**
 * Sends to the addresses the rule allows and drops the rest without sending. A message left with
 * no address is `no_target`: this environment has nobody to send it to.
 */
export function guardedEmail(rule: RecipientRule, transport: EmailTransport): EmailTransport {
  return async message => {
    const guarded = guardedMessage(rule, message);
    return guarded === null ? 'no_target' : await transport(guarded);
  };
}

/** The notice email transport: Mailgun behind the recipient rule, or null where mail is not on. */
export function noticeEmailTransport(
  mail: MailSettings,
  fetcher: typeof fetch
): EmailTransport | null {
  return mail.status === 'on'
    ? guardedEmail(mail.recipients, mailgunEmail(mail.mailgun, fetcher))
    : null;
}

function mailResultOf(result: MailgunEmailResult): MailResult {
  switch (result.outcome) {
    case 'sent':
      return 'sent';
    case 'retryable_failure':
      return {
        outcome: 'retryable',
        ...(result.reason === undefined ? {} : { reason: result.reason }),
      };
    case 'permanent_failure':
    case 'no_target':
    case 'not_configured':
      return {
        outcome: 'failed',
        ...(result.reason === undefined ? {} : { reason: result.reason }),
      };
  }
}

const IF_NOT_ASKED =
  'If you did not ask to sign in, ignore this email. Do not forward it to anyone.';

/**
 * The sign-in email: the link, the code when there is one, and the expiry, as plain text and as
 * HTML in Web's email layout (the button and code box of Web's sign-in emails). Neither part names
 * the address or anything else about the account.
 */
export function signInEmail(message: SignInEmail): Omit<EmailMessage, 'to'> {
  const until = `${message.expiresAt.toISOString().slice(11, 16)} UTC`;
  const lead = 'Open this link to sign in to Kilo:';
  const codeLead = 'Or enter this code on the sign-in page:';
  const minutes = UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS / 60;
  const expiry = message.recovery
    ? `${message.code === null ? 'The link works' : 'The link and the code work'} only in the browser where you started, until ${message.expiresAt.toISOString().slice(11, 19)} UTC.`
    : message.code === null
      ? `The link works for ${minutes} minutes, until ${until}.`
      : `The link and the code work for ${minutes} minutes, until ${until}.`;
  const text = [lead, '', message.link, ''];
  const body: EmailBlock[] = [
    { kind: 'paragraph', text: lead },
    { kind: 'link', label: 'Sign in to Kilo', href: message.link },
  ];
  if (message.code !== null) {
    text.push(`${codeLead} ${message.code}`, '');
    body.push({ kind: 'code', lead: codeLead, code: message.code });
  }
  text.push(expiry, '', IF_NOT_ASKED);
  return {
    subject: 'Sign in to Kilo',
    text: text.join('\n'),
    html: emailHtml({
      title: 'Sign in to Kilo',
      body,
      note: { lead: 'Security Notice:', text: expiry },
      footer: [IF_NOT_ASKED],
      year: message.expiresAt.getUTCFullYear(),
    }),
  };
}

/**
 * The email sign-in of one request. `issuer` names the host the Turnstile token must come from;
 * `recordingMailer` is non-null only in the development entry.
 */
export function emailSignIn(
  settings: SignInConfig,
  issuer: string,
  recordingMailer: SignInMailer | null,
  fetcher: typeof fetch
): EmailSignIn {
  const { emailHashKey: hash, mail } = settings;
  const hashMissing = hash.status === 'misconfigured' ? hash.missing : [];
  if (mail.status === 'misconfigured') {
    return { status: 'misconfigured', missing: [...hashMissing, ...mail.missing] };
  }
  if (mail.status === 'unavailable') return { status: 'unavailable' };
  if (mail.status === 'on') {
    if (hash.status !== 'on') {
      return { status: 'misconfigured', missing: ['SIGNIN_EMAIL_HASH_KEY'] };
    }
    const send = mailgunEmailDetailed(mail.mailgun, fetcher);
    return {
      status: 'on',
      hashKey: hash.hashKey,
      delivery: {
        kind: 'mailgun',
        mailer: async message => {
          const guarded = guardedMessage(mail.recipients, {
            to: [message.to],
            ...signInEmail(message),
          });
          if (guarded === null) return { outcome: 'failed', reason: 'recipient_refused' };
          return mailResultOf(await send(guarded));
        },
        turnstile: turnstileCheck(mail.turnstile, new URL(issuer).hostname, fetcher),
        siteKey: mail.turnstile.siteKey,
        recipients: mail.recipients,
      },
    };
  }
  // Without the mail settings only an entry that records mail has a sender; the hash key alone
  // switches nothing on.
  if (recordingMailer === null || hash.status === 'off') return { status: 'off' };
  if (hash.status === 'misconfigured') return { status: 'misconfigured', missing: hashMissing };
  if (hash.status === 'unavailable') return { status: 'unavailable' };
  return {
    status: 'on',
    hashKey: hash.hashKey,
    delivery: { kind: 'recording', mailer: recordingMailer },
  };
}
