import {
  UTS_BOT_KEY_FLAGGED_GRACE_DAYS,
  UTS_OAUTH_PROVIDER_DISPLAY_NAMES,
  UtsCredentialNoticeKindSchema,
  type UtsNoticeKind,
  type UtsNoticeOutOfBandChannel,
  type UtsOAuthProvider,
} from '@kilocode/uts-contracts';
import { CfCitySchema, CfCountrySchema } from '@kilocode/worker-utils/client-geo';
import { z } from 'zod';
import { emailHtml } from './email-layout';

/**
 * What each security notice says, and on which channels (design 5.13). Every notice row is the
 * in-app notice, which the security page always shows. Push and email follow in that order: push
 * first, then email, each tried for every notice of a kind that uses it. Email always follows a
 * push, because a device that receives push may be one a thief signed in, while the address on
 * file is the user's.
 *
 * No notice carries a link, in any channel: a link that performs a state change invites phishing
 * and lets a mail scanner act by accident. A notice names the event, the time and the approximate
 * network, and it points the reader to the security page of their account. `plainText` refuses
 * any text that a mail client or a phone could turn into a link.
 *
 * No notice carries text that the client, or a third party, chose either: a device label, a
 * platform string or an app's name is the attacker's own words when the event is an attack (a
 * phone number, an instruction). The text uses only fixed words: the kind of device from a closed
 * list, the place from the network (letters only), and closed names for methods. Those raw values
 * stay on the security page, in the sign-in and credential lists.
 */

export type NoticeKind = UtsNoticeKind;
export type OutOfBandChannel = UtsNoticeOutOfBandChannel;

/**
 * The out-of-band channels of each kind, in the order they are tried. The sign-in code stop goes
 * by push only: it starts when a flood of sign-in emails reaches the address (design 5.3).
 */
export const NOTICE_CHANNEL_PLAN: Readonly<Record<NoticeKind, readonly OutOfBandChannel[]>> = {
  new_device_network: ['push', 'email'],
  sign_in_method_changed: ['push', 'email'],
  primary_email_changed: ['push', 'email'],
  credential_created: ['push', 'email'],
  device_sign_in_approved: ['push', 'email'],
  ci_trust_policy_changed: ['push', 'email'],
  third_party_client_approved: ['push', 'email'],
  sessions_revoked: ['push', 'email'],
  suspicious_sign_in: ['push', 'email'],
  sign_in_code_stopped: ['push'],
  bot_key_flagged: ['push', 'email'],
  credential_leaked: ['push', 'email'],
};

/** The kind of client that signed in, as the sign-in trigger records it; a closed list. */
const DEVICE_WORDS = {
  browser: 'a web browser',
  desktop: 'a desktop client, such as the Kilo CLI',
  mobile: 'a mobile device',
} as const;

/**
 * The `details` fields the notice text reads. A producer may store more; a field of the wrong
 * shape is left out of the text rather than failing the notice.
 */
const NoticeDetailsSchema = z.object({
  deviceKind: z.enum(['browser', 'desktop', 'mobile']).optional().catch(undefined),
  country: CfCountrySchema.optional().catch(undefined),
  /** The city from the network's location (Cloudflare), not from the client. */
  city: CfCitySchema.optional().catch(undefined),
  credential: UtsCredentialNoticeKindSchema.optional().catch(undefined),
  /** A sign-in method or passkey change: what changed and how. */
  method: z.string().max(32).optional().catch(undefined),
  /** Some producers store the OAuth provider name instead of `method`. */
  provider: z.string().max(32).optional().catch(undefined),
  change: z.enum(['added', 'removed', 'passkey_added']).optional().catch(undefined),
  /** Set when Kilo support made the change; the notice never names the staff member. */
  actor: z.enum(['user', 'support']).optional().catch(undefined),
  flaggedKeys: z.number().int().positive().optional().catch(undefined),
  /** Active OIDC trust policies that a member who left or lost its admin role created. */
  oidcPolicies: z.number().int().positive().optional().catch(undefined),
});
export type NoticeDetails = z.infer<typeof NoticeDetailsSchema>;

/** Text that could become a link: a scheme, `www.`, a dotted host name, or an address with `@`. */
const LINK_LIKE = /:\/\/|\bwww\.|[\p{L}\p{N}-]\.\p{L}{2,}|@|\b(?:https?|mailto|tel|sms):/iu;

export class LinkInNoticeError extends Error {
  override name = 'LinkInNoticeError';
  constructor() {
    super('a notice text must not hold anything a reader could open as a link');
  }
}

/** Returns `text` when it holds nothing that reads as a link, and throws otherwise. */
export function plainText(text: string): string {
  if (LINK_LIKE.test(text)) throw new LinkInNoticeError();
  return text;
}

/**
 * A place name as notice text: letters, spaces, `-` and `'` only, at most 40 characters. A digit,
 * a dot or any other sign becomes a space, so no number, host or address can ride on it.
 */
export function placeName(value: string): string {
  return value
    .replace(/[^\p{L} '-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
    .trim();
}

function methodName(method: string): string {
  if (method === 'passkey') return 'A passkey';
  if (method === 'workos') return 'Single sign-on';
  if (method === 'email') return 'Email sign-in';
  if (!Object.hasOwn(UTS_OAUTH_PROVIDER_DISPLAY_NAMES, method)) return 'A sign-in method';
  const provider = method as UtsOAuthProvider;
  const name = UTS_OAUTH_PROVIDER_DISPLAY_NAMES[provider];
  return provider === 'apple' ? `Sign in with ${name}` : `${name} sign-in`;
}

function what(kind: NoticeKind, details: NoticeDetails): { title: string; line: string } {
  const by = details.actor === 'support' ? ' by Kilo support' : '';
  switch (kind) {
    case 'new_device_network':
      return {
        title: 'New sign-in from a new device and network',
        line: 'Your Kilo account was signed in to from a device and a network it has not used before.',
      };
    case 'sign_in_method_changed': {
      if (details.change === 'passkey_added') {
        return {
          title: 'Sign-in method changed',
          line: `A passkey was added on your Kilo account${by}.`,
        };
      }
      const method = details.method ?? details.provider;
      const name = method === undefined ? 'A passkey or sign-in method' : methodName(method);
      const change = details.change === undefined ? 'added or removed' : details.change;
      return {
        title: 'Sign-in method changed',
        line: `${name} was ${change} on your Kilo account${by}.`,
      };
    }
    case 'primary_email_changed':
      return {
        title: 'Account email changed',
        line: `The email address of your Kilo account was changed${by}. This notice goes to the previous and the new address.`,
      };
    case 'credential_created':
      if (details.credential === 'bot_key') {
        return {
          title: 'New organization bot key',
          line: 'Your Kilo account created an organization bot key.',
        };
      }
      if (details.credential === 'oidc_policy') {
        return {
          title: 'New OIDC trust policy',
          line: 'Your Kilo account added an OIDC trust policy for an organization service account.',
        };
      }
      return {
        title: 'New personal access token',
        line: 'A personal access token was created for your Kilo account.',
      };
    case 'device_sign_in_approved':
      return {
        title: 'Device sign-in approved',
        line: 'A device sign-in, such as one of the Kilo CLI, was approved from your Kilo account.',
      };
    case 'ci_trust_policy_changed':
      return {
        title: 'CI access changed',
        line: 'A CI trust policy, which lets a CI workflow act for your Kilo account, was created or changed.',
      };
    case 'third_party_client_approved':
      return {
        title: 'App access approved',
        line: 'An app was given access to your Kilo account. The security page names it.',
      };
    case 'sessions_revoked':
      return {
        title: 'Sessions signed out',
        line: `One or more sessions or devices of your Kilo account were signed out${by}.`,
      };
    case 'suspicious_sign_in':
      return {
        title: 'Unusual sign-in activity',
        line: 'Kilo saw sign-in activity on your account that looks unusual.',
      };
    case 'sign_in_code_stopped':
      return {
        title: 'Sign-in codes paused',
        line: 'Many sign-in codes were asked for your account, so Kilo stopped sending codes for 1 hour. Sign-in emails carry only the sign-in link until then.',
      };
    case 'bot_key_flagged': {
      const policies =
        details.oidcPolicies === undefined
          ? null
          : `OIDC trust policies that still work after their creator left your organization or lost its owner or admin role: ${details.oidcPolicies}. Review them on the service accounts page of your organization.`;
      if (policies !== null && details.flaggedKeys === undefined) {
        return { title: 'Organization OIDC trust policies need review', line: policies };
      }
      const keys =
        details.flaggedKeys === undefined ? 'Bot keys' : `${details.flaggedKeys} bot key(s)`;
      const flagged = `${keys} of a member who left your organization or lost its owner or admin role were flagged. They stop working ${UTS_BOT_KEY_FLAGGED_GRACE_DAYS} days after they were flagged unless an owner or admin keeps them.`;
      return {
        title: 'Organization bot keys flagged',
        line: policies === null ? flagged : `${flagged} ${policies}`,
      };
    }
    case 'credential_leaked':
      return details.credential === 'bot_key'
        ? {
            title: 'Leaked organization bot key revoked',
            line: 'GitHub secret scanning found an organization bot key you created in public content, so Kilo revoked it. Create a new key and remove the old one from where it was published.',
          }
        : {
            title: 'Leaked personal access token revoked',
            line: 'GitHub secret scanning found a personal access token of your Kilo account in public content, so Kilo revoked it. Create a new token and remove the old one from where it was published.',
          };
  }
}

/** `2026-11-26 14:05 UTC`. */
function utcMinute(time: Date): string {
  return `${time.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export type RenderedNotice = {
  title: string;
  /** The event, the time, the approximate network and the device, one fact per line. */
  text: string;
};

export function renderNotice(
  kind: NoticeKind,
  rawDetails: unknown,
  createdAt: Date
): RenderedNotice {
  const details = NoticeDetailsSchema.catch({}).parse(rawDetails);
  const { title, line } = what(kind, details);
  const lines = [line, `Time: ${utcMinute(createdAt)}`];
  const place = [details.city, details.country]
    .filter(part => part !== undefined)
    .map(placeName)
    .filter(part => part !== '');
  if (place.length > 0) {
    lines.push(`Approximate location, from the network: ${place.join(', ')}`);
  }
  if (details.deviceKind !== undefined) lines.push(`Device: ${DEVICE_WORDS[details.deviceKind]}`);
  return { title: plainText(title), text: plainText(lines.join('\n')) };
}

/** What every email adds below the notice text. */
const IF_YOU = 'If this was you, there is nothing to do.';
const IF_NOT_YOU_LEAD = 'If it was not you,';
const IF_NOT_YOU =
  'sign in to Kilo as usual and open the security page in your account settings. There you can see your sessions and credentials and sign out what you do not know. You can also contact Kilo support from the app.';
const NEVER_ASKS =
  'Kilo never asks for your password, sign-in codes or tokens. This email holds no links.';

export type NoticeEmail = { subject: string; text: string; html: string };
export type NoticePush = { title: string; body: string };

/**
 * The notice as plain text and as HTML in Web's email layout. The HTML holds the same words and
 * no anchor: the layout renders a link only from a `link` block, which a notice never uses.
 */
export function noticeEmail(rendered: RenderedNotice, year: number): NoticeEmail {
  // The event line, then its facts (the time always, the place and the device when known).
  const [line, ...facts] = rendered.text.split('\n');
  return {
    subject: plainText(`Kilo security notice: ${rendered.title}`),
    text: plainText(
      `${rendered.text}\n\n${[IF_YOU, `${IF_NOT_YOU_LEAD} ${IF_NOT_YOU}`, NEVER_ASKS].join('\n')}`
    ),
    html: emailHtml({
      title: rendered.title,
      body: [
        { kind: 'paragraph', text: line },
        { kind: 'details', lines: facts },
        { kind: 'paragraph', text: IF_YOU },
      ],
      note: { lead: IF_NOT_YOU_LEAD, text: IF_NOT_YOU },
      footer: [NEVER_ASKS],
      year,
    }),
  };
}

/** Push carries the event line only; the security page shows the rest. */
export function noticePush(rendered: RenderedNotice): NoticePush {
  const [line] = rendered.text.split('\n');
  return { title: rendered.title, body: plainText(line ?? rendered.title) };
}
