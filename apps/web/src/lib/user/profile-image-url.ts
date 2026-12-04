const MAX_IMAGE_URL_LENGTH = 2048;
const MAX_SEARCHABLE_DISPLAY_NAME_LENGTH = 200;
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/u;
const PLACEHOLDER_DISPLAY_NAME_RE = /^(undefined|null)(\s+(undefined|null))?$/i;
const IPV4_LITERAL_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isDisallowedIpv4(host: string): boolean {
  const match = IPV4_LITERAL_RE.exec(host);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isDisallowedIpv6(bracketedHost: string): boolean {
  const ip = bracketedHost.slice(1, -1).toLowerCase();
  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) return true;
  if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true;
  return false;
}

function isDisallowedImageHost(hostname: string): boolean {
  if (!hostname) return true;
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return isDisallowedIpv6(hostname);
  }
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  return isDisallowedIpv4(host);
}

/**
 * Validates and normalizes an optional profile picture URL. Only credential-free
 * HTTPS URLs pointing to public hosts whose normalized form fits within 2,048
 * characters are accepted.
 */
export function validHttpsImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_IMAGE_URL_LENGTH) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      isDisallowedImageHost(parsed.hostname) ||
      parsed.href.length > MAX_IMAGE_URL_LENGTH
    ) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * A trimmed 1..200 character display name without email markers (`@`/`＠`),
 * control/format characters, or OAuth placeholder strings.
 */
export function isSearchableDisplayName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SEARCHABLE_DISPLAY_NAME_LENGTH) return false;
  if (trimmed.includes('@') || trimmed.includes('＠')) return false;
  if (CONTROL_OR_FORMAT_RE.test(trimmed)) return false;
  if (PLACEHOLDER_DISPLAY_NAME_RE.test(trimmed)) return false;
  return true;
}

/**
 * Returns the trimmed replacement name when the stored name is not searchable
 * and the incoming OAuth/SSO name is a real searchable name (not an email
 * local-part fallback when `email` is provided).
 */
export function backfillSearchableDisplayName(
  existingName: unknown,
  incomingName: unknown,
  email?: string | null
): string | null {
  if (isSearchableDisplayName(existingName)) return null;
  if (typeof incomingName !== 'string' || !isSearchableDisplayName(incomingName)) return null;
  const trimmedIncoming = incomingName.trim();
  if (typeof email === 'string' && email.includes('@')) {
    const localPart = email.trim().split('@')[0]?.toLowerCase();
    if (localPart && trimmedIncoming.toLowerCase() === localPart) {
      return null;
    }
  }
  return trimmedIncoming;
}
