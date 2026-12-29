import type { UtsNoticeAttemptOutcome, UtsNoticeKind } from '@kilocode/uts-contracts';
import { fetchWithTimeout } from '@kilocode/worker-utils';
import { isMailAddress } from '../signin/email/address';

/**
 * The push and email providers UTS sends notices through (design 5.13): Expo push through the
 * `notifications` Worker, which holds every user's Expo push tokens and the Expo access token,
 * and Mailgun for email. Each transport answers one outcome per message:
 *
 * | Outcome | Meaning |
 * |---|---|
 * | `sent` | The provider accepted the message for at least one device or address |
 * | `no_target` | The account has nothing to send to on this channel (no push device) |
 * | `not_configured` | This environment has no provider for the channel |
 * | `retryable_failure` | The provider or the network failed; a later round may succeed |
 * | `permanent_failure` | The provider refused the message; a retry would fail the same way |
 */

export type ChannelOutcome = UtsNoticeAttemptOutcome;

export type PushMessage = {
  accountId: string;
  /** One key per notice, so a retried round that already reached the devices is not repeated. */
  idempotencyKey: string;
  kind: UtsNoticeKind;
  title: string;
  body: string;
};

export type EmailMessage = {
  /** One or two addresses; each gets its own message, so neither sees the other. */
  to: readonly string[];
  subject: string;
  text: string;
  /** The same message in Web's email layout (`./email-layout`). */
  html: string;
};

export type PushTransport = (message: PushMessage) => Promise<ChannelOutcome>;
export type EmailTransport = (message: EmailMessage) => Promise<ChannelOutcome>;

/** Null where the environment has no provider for the channel. */
export type NoticeTransports = { push: PushTransport | null; email: EmailTransport | null };

/** Every provider call gives up after this long and counts as a retryable failure. */
export const PROVIDER_TIMEOUT_MS = 10_000;

export type MailgunConfig = {
  /** The API host of the region that holds the sending domain, such as `https://api.mailgun.net`. */
  baseUrl: string;
  domain: string;
  /** The sender, such as `Kilo <security@...>`. */
  from: string;
  apiKey: string;
};

export type MailgunEmailResult = { outcome: ChannelOutcome; reason?: string };

/**
 * Email through Mailgun's messages API, as a plain-text part and an HTML part in Web's email
 * layout. Tracking is off, so Mailgun rewrites no link and adds no pixel. `recipient-variables`
 * makes Mailgun send each address its own message. Mailgun reads `to` as an address list, so a
 * recipient that is not a plain addr-spec in any letter case (`isMailAddress`) is dropped before
 * the call (a display name or a comma could otherwise reach another mailbox), as `guardedEmail`
 * drops an address the recipient rule refuses; a message left with no address is `no_target`.
 * `fetcher` is the global `fetch` in a Worker and a fake in tests. The safe failure reason is kept
 * beside the outcome; a caller that only needs the outcome uses `mailgunEmail`.
 */
export function mailgunEmailDetailed(
  config: MailgunConfig,
  fetcher: typeof fetch
): (message: EmailMessage) => Promise<MailgunEmailResult> {
  const url = `${config.baseUrl}/v3/${encodeURIComponent(config.domain)}/messages`;
  const authorization = `Basic ${btoa(`api:${config.apiKey}`)}`;
  return async message => {
    const to = message.to.filter(address => isMailAddress(address.toLowerCase()));
    if (to.length < message.to.length) {
      console.error(
        JSON.stringify({
          event: 'uts.mail.recipient_invalid',
          dropped: message.to.length - to.length,
        })
      );
    }
    if (to.length === 0) return { outcome: 'no_target', reason: 'recipient_invalid' };
    const form = new FormData();
    form.set('from', config.from);
    for (const address of to) form.append('to', address);
    form.set('recipient-variables', JSON.stringify(Object.fromEntries(to.map(a => [a, {}]))));
    form.set('subject', message.subject);
    form.set('text', message.text);
    form.set('html', message.html);
    form.set('o:tracking', 'no');
    form.set('o:tracking-clicks', 'no');
    form.set('o:tracking-opens', 'no');
    form.set('h:Auto-Submitted', 'auto-generated');
    let response: Response;
    try {
      response = await fetchWithTimeout(
        fetcher,
        url,
        {
          method: 'POST',
          headers: { Authorization: authorization },
          redirect: 'manual',
          body: form,
        },
        PROVIDER_TIMEOUT_MS
      );
    } catch {
      return { outcome: 'retryable_failure', reason: 'unreachable' };
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return { outcome: 'sent' };
    return {
      outcome:
        response.status === 429 || response.status >= 500
          ? 'retryable_failure'
          : 'permanent_failure',
      reason: `http_${response.status}`,
    };
  };
}

function httpStatusFromReason(reason: string | undefined): number | undefined {
  if (reason === undefined) return undefined;
  const match = /^http_(\d{3})$/.exec(reason);
  if (match === null) return undefined;
  const status = Number(match[1]);
  return status >= 100 && status <= 599 ? status : undefined;
}

/** The Mailgun email transport, without the detailed failure reason. */
export function mailgunEmail(config: MailgunConfig, fetcher: typeof fetch): EmailTransport {
  const send = mailgunEmailDetailed(config, fetcher);
  return async message => {
    const result = await send(message);
    if (result.outcome === 'retryable_failure' || result.outcome === 'permanent_failure') {
      const status = httpStatusFromReason(result.reason);
      console.error(
        JSON.stringify({
          event: 'uts.mail.send_failed',
          outcome: result.outcome,
          ...(result.reason === undefined ? {} : { reason: result.reason }),
          ...(status === undefined ? {} : { status }),
        })
      );
    }
    return result.outcome;
  };
}
