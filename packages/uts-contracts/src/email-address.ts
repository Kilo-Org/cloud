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

function alternativeDomainVariants(domain: string, compatibility = true): string[] {
  if (!domain.includes('.') && !domain.startsWith('xn--')) return [];
  return domainSpellingVariants(domain, { compatibility }).filter(variant => variant !== domain);
}

// Caps the number of stored spellings returned for one address and keeps local
// dot patterns bounded so compatibility-domain variants cannot multiply out.
const MAX_EMAIL_VARIANTS = 512;
const MAX_GMAIL_LOCAL_VARIANTS = 64;
const MAX_PRIMARY_COMPATIBILITY_DOMAINS = 4;

// Local-part spellings that earlier Gmail normalization treated as the same
// mailbox: all positions where dots could appear, emitted in order of dot count
// and capped so long mailboxes keep common single- and double-dot spellings.
function gmailLocalPartVariants(mailbox: string): string[] {
  if (mailbox === '' || mailbox.includes('.')) return [mailbox];
  const chars = [...mailbox];
  const positions = chars.length + 1;
  const variants = new Set<string>([mailbox]);
  const addWithDots = (dotPositions: readonly number[]) => {
    const dots = new Set(dotPositions);
    let variant = '';
    for (let position = 0; position < positions; position += 1) {
      if (dots.has(position)) variant += '.';
      if (position < chars.length) variant += chars[position];
    }
    variants.add(variant);
  };
  for (
    let dotCount = 1;
    dotCount <= positions && variants.size < MAX_GMAIL_LOCAL_VARIANTS;
    dotCount += 1
  ) {
    const selected: number[] = [];
    const choose = (start: number, remaining: number) => {
      if (variants.size >= MAX_GMAIL_LOCAL_VARIANTS) return;
      if (remaining === 0) {
        addWithDots(selected);
        return;
      }
      for (
        let position = start;
        position <= positions - remaining && variants.size < MAX_GMAIL_LOCAL_VARIANTS;
        position += 1
      ) {
        selected.push(position);
        choose(position + 1, remaining - 1);
        selected.pop();
      }
    };
    choose(0, dotCount);
  }
  return [...variants];
}

function compatibilityPriority(value: string): number {
  let fullwidth = 0;
  let nonAscii = 0;
  for (const char of value) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint >= 0xff01 && codePoint <= 0xff5e) fullwidth += 1;
    if (codePoint > 0x7f) nonAscii += 1;
  }
  return fullwidth * 1000 + nonAscii;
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
  const addVariant = (value: string) => {
    if (variants.size < MAX_EMAIL_VARIANTS) variants.add(value);
  };
  const at = canonical.lastIndexOf('@');
  if (at !== -1) {
    const local = canonical.slice(0, at);
    const domain = canonical.slice(at + 1);
    const gmail = isGmailEmailDomain(domain);
    const locals = new Set<string>([local]);
    if (gmail) {
      for (const variant of gmailLocalPartVariants(local)) locals.add(variant);
      const legacyAt = legacy.lastIndexOf('@');
      if (legacyAt !== -1) locals.add(legacy.slice(0, legacyAt));
    }

    const baseDomains = gmail ? [domain, 'googlemail.com'] : [domain];
    for (const baseDomain of baseDomains) {
      for (const localVariant of locals) addVariant(`${localVariant}@${baseDomain}`);
    }

    const coreDomainVariants = new Set<string>();
    const compatibilityDomainVariants = new Set<string>();
    for (const baseDomain of baseDomains) {
      for (const variant of alternativeDomainVariants(baseDomain, false)) {
        coreDomainVariants.add(variant);
      }
      for (const variant of alternativeDomainVariants(baseDomain, true)) {
        if (!coreDomainVariants.has(variant)) compatibilityDomainVariants.add(variant);
      }
    }
    for (const domainVariant of coreDomainVariants) {
      for (const localVariant of locals) addVariant(`${localVariant}@${domainVariant}`);
    }

    const prioritizedCompatibility = [...compatibilityDomainVariants].sort((left, right) => {
      const difference = compatibilityPriority(right) - compatibilityPriority(left);
      if (difference !== 0) return difference;
      if (left.length !== right.length) return left.length - right.length;
      return left < right ? -1 : left > right ? 1 : 0;
    });
    for (const domainVariant of prioritizedCompatibility.slice(
      0,
      MAX_PRIMARY_COMPATIBILITY_DOMAINS
    )) {
      for (const localVariant of locals) addVariant(`${localVariant}@${domainVariant}`);
    }
    for (const domainVariant of prioritizedCompatibility) addVariant(`${local}@${domainVariant}`);
  }
  return [...variants];
}
