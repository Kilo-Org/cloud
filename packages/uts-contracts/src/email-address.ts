import {
  domainSpellingVariants,
  normalizeSsoDomain,
} from '@kilocode/app-shared/organizations/sso-domain';

const PLAIN_ASCII_DOMAIN = /^[a-z0-9.-]+$/;

/**
 * Canonicalizes the domain part of an email address: plain ASCII domains without Punycode
 * labels are lowercased and trimmed directly, while IDN and Punycode domains are converted to
 * their lowercase ASCII A-label form. Invalid or non-standard domains fall back to the trimmed
 * lowercase input.
 */
export function canonicalizeEmailDomain(domain: string): string {
  const lowered = domain.trim().toLowerCase();
  if (PLAIN_ASCII_DOMAIN.test(lowered) && !lowered.includes('xn--')) return lowered;
  return normalizeSsoDomain(lowered) ?? lowered;
}

/** Whether a domain is one of the Gmail mailbox domains whose local parts ignore dots. */
export function isGmailEmailDomain(domain: string | null | undefined): boolean {
  return domain === 'gmail.com' || domain === 'googlemail.com';
}

/**
 * The normalization applied before domains were canonicalized to ASCII A-labels. Kept for
 * matching stored derivations (normalized_email, deletion tombstones, email-code rows) written
 * by earlier releases.
 */
export function legacyNormalizeEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return trimmed;

  let local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);

  const plusIndex = local.indexOf('+');
  if (plusIndex > 0) {
    local = local.slice(0, plusIndex);
  }

  if (!isGmailEmailDomain(domain)) return `${local}@${domain}`;

  const mailbox = local.replaceAll('.', '');
  return `${mailbox === '' ? local : mailbox}@gmail.com`;
}

/**
 * Canonicalizes an email address for duplicate detection and per-mailbox limits: trims and
 * lowercases it, drops a `+tag` only when the local part has text before the `+` (a leading `+`
 * is kept because no shorter mailbox remains), drops dots from a Gmail local part without
 * collapsing it to empty, and canonicalizes googlemail.com to gmail.com.
 */
export function normalizeEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return trimmed;

  let local = trimmed.slice(0, at);
  const domain = canonicalizeEmailDomain(trimmed.slice(at + 1));

  const plusIndex = local.indexOf('+');
  if (plusIndex > 0) {
    local = local.slice(0, plusIndex);
  }

  if (!isGmailEmailDomain(domain)) return `${local}@${domain}`;

  const mailbox = local.replaceAll('.', '');
  return `${mailbox === '' ? local : mailbox}@gmail.com`;
}

function alternativeDomainVariants(domain: string): string[] {
  if (!domain.includes('.') && !domain.startsWith('xn--')) return [];
  return domainSpellingVariants(domain).filter(variant => variant !== domain);
}

// Local-part spellings that earlier Gmail normalization treated as the same
// mailbox: all positions where dots could appear (or a single-dot set for long
// local parts so the variant list stays bounded).
function gmailLocalPartVariants(mailbox: string): string[] {
  if (mailbox === '' || mailbox.includes('.')) return [mailbox];
  const chars = [...mailbox];
  const variants = new Set<string>([mailbox]);
  if (chars.length <= 4) {
    const positions = chars.length + 1;
    for (let mask = 1; mask < 1 << positions; mask += 1) {
      let variant = '';
      for (let position = 0; position < positions; position += 1) {
        if ((mask & (1 << position)) !== 0) variant += '.';
        if (position < chars.length) variant += chars[position];
      }
      variants.add(variant);
    }
  } else {
    for (let position = 0; position <= chars.length; position += 1) {
      variants.add(`${chars.slice(0, position).join('')}.${chars.slice(position).join('')}`);
    }
  }
  return [...variants];
}

/**
 * Equivalent stored forms a normalized email address can take: the current canonical
 * A-label form, the raw lower-case form written by earlier releases, the Unicode (NFC and NFD)
 * spellings of IDN domains (including mixed Punycode/Unicode labels), compatibility spellings
 * such as partial fullwidth or ligature domain labels, and Gmail local-part spellings that
 * earlier releases kept when a compatibility-spelled Gmail domain bypassed dot stripping.
 * Lookups compare against all of them so rows written under the earlier rule still match.
 */
export function normalizeEmailVariants(email: string): string[] {
  const canonical = normalizeEmail(email);
  const legacy = legacyNormalizeEmail(email);
  const variants = new Set<string>([canonical, legacy]);
  const at = canonical.lastIndexOf('@');
  if (at !== -1) {
    const local = canonical.slice(0, at);
    const domain = canonical.slice(at + 1);
    const locals = new Set<string>([local]);
    if (isGmailEmailDomain(domain)) {
      for (const variant of gmailLocalPartVariants(local)) locals.add(variant);
      const legacyAt = legacy.lastIndexOf('@');
      if (legacyAt !== -1) locals.add(legacy.slice(0, legacyAt));
    }
    const domainVariants = new Set(alternativeDomainVariants(domain));
    if (isGmailEmailDomain(domain)) {
      for (const variant of alternativeDomainVariants('googlemail.com')) {
        domainVariants.add(variant);
      }
      domainVariants.add('googlemail.com');
    }
    for (const localVariant of locals) {
      variants.add(`${localVariant}@${domain}`);
      for (const variant of domainVariants) {
        variants.add(`${localVariant}@${variant}`);
      }
    }
  }
  return [...variants];
}
