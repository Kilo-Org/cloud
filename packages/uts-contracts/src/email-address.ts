import {
  decodePunycodeLabel,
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

function unicodeDomainVariants(domain: string): string[] {
  const labels = domain.split('.');
  if (!labels.some(label => label.startsWith('xn--'))) return [];
  let decodedAny = false;
  const decoded = labels.map(label => {
    if (!label.startsWith('xn--')) return label;
    const unicode = decodePunycodeLabel(label);
    if (unicode === null) return label;
    decodedAny = true;
    return unicode;
  });
  if (!decodedAny) return [];
  const unicode = decoded.join('.');
  return [...new Set([unicode.normalize('NFC'), unicode.normalize('NFD')])];
}

/**
 * Every equivalent stored form a normalized email address can take: the current canonical
 * A-label form, the raw lower-case form written by earlier releases, and the Unicode (NFC and
 * NFD) spellings of IDN domains. Lookups compare against all of them so rows written under the
 * earlier rule still match.
 */
export function normalizeEmailVariants(email: string): string[] {
  const canonical = normalizeEmail(email);
  const variants = new Set<string>([canonical, legacyNormalizeEmail(email)]);
  const at = canonical.lastIndexOf('@');
  if (at !== -1) {
    const local = canonical.slice(0, at);
    const domain = canonical.slice(at + 1);
    for (const variant of unicodeDomainVariants(domain)) {
      variants.add(`${local}@${variant}`);
    }
  }
  return [...variants];
}
