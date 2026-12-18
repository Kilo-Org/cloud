const MAX_IMAGE_URL_LENGTH = 2048;
const MAX_SEARCHABLE_DISPLAY_NAME_LENGTH = 200;
export const MAX_SELF_SERVE_DISPLAY_NAME_LENGTH = 100;
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/u;
const INVISIBLE_FILLER_RE = /[\u115f\u1160\u2800\u3164\uffa0]/;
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
 * control/format characters, invisible blank fillers, or OAuth placeholder strings.
 */
export function isSearchableDisplayName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SEARCHABLE_DISPLAY_NAME_LENGTH) return false;
  if (trimmed.includes('@') || trimmed.includes('＠')) return false;
  if (CONTROL_OR_FORMAT_RE.test(trimmed)) return false;
  if (INVISIBLE_FILLER_RE.test(trimmed)) return false;
  if (PLACEHOLDER_DISPLAY_NAME_RE.test(trimmed)) return false;
  return true;
}

function emailLocalParts(email?: string | null | readonly (string | null | undefined)[]): string[] {
  const list = Array.isArray(email) ? email : [email];
  const parts: string[] = [];
  for (const entry of list) {
    if (typeof entry !== 'string' || !entry.includes('@')) continue;
    const localPart = entry.trim().split('@')[0]?.toLowerCase();
    if (localPart) parts.push(localPart);
  }
  return parts;
}

/**
 * Whether `name` matches the local part (before `@`) of any provided email
 * address, case-insensitively. Sign-in fallbacks (magic-link, OIDC without a
 * real name) often store `email.split('@')[0]` as the display name.
 */
export function isEmailLocalPartFallback(
  name: unknown,
  email?: string | null | readonly (string | null | undefined)[]
): boolean {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim().toLowerCase();
  if (!trimmed) return false;
  return emailLocalParts(email).includes(trimmed);
}

/**
 * Picks the best available profile display name from an explicit `name` claim
 * and a `given_name` + `family_name` concatenation. When `name` is unsearchable
 * or merely an email local-part fallback and `fullName` is a real searchable
 * name, `fullName` wins.
 */
export function preferredProfileDisplayName(
  name: unknown,
  fullName: unknown,
  email?: string | null | readonly (string | null | undefined)[]
): string {
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  const trimmedFull = typeof fullName === 'string' ? fullName.trim() : '';
  if (isSearchableDisplayName(trimmedName) && !isEmailLocalPartFallback(trimmedName, email)) {
    return trimmedName;
  }
  if (isSearchableDisplayName(trimmedFull) && !isEmailLocalPartFallback(trimmedFull, email)) {
    return trimmedFull;
  }
  if (isSearchableDisplayName(trimmedName)) return trimmedName;
  if (isSearchableDisplayName(trimmedFull)) return trimmedFull;
  return '';
}

/**
 * Returns the trimmed replacement name when the stored name is not searchable
 * or is an email local-part fallback, and the incoming OAuth/SSO name is a
 * real searchable name (not an email local-part fallback for any provided
 * email).
 */
export function backfillSearchableDisplayName(
  existingName: unknown,
  incomingName: unknown,
  email?: string | null | readonly (string | null | undefined)[],
  incomingHandle?: string | null
): string | null {
  const existingIsLocalPart = isEmailLocalPartFallback(existingName, email);
  if (isSearchableDisplayName(existingName) && !existingIsLocalPart) {
    return null;
  }
  if (typeof incomingName !== 'string' || !isSearchableDisplayName(incomingName)) return null;
  const trimmedIncoming = incomingName.trim();
  if (isEmailLocalPartFallback(trimmedIncoming, email)) {
    return null;
  }
  if (
    existingIsLocalPart &&
    typeof incomingHandle === 'string' &&
    incomingHandle.trim().length > 0 &&
    trimmedIncoming.toLowerCase() === incomingHandle.trim().toLowerCase()
  ) {
    return null;
  }
  return trimmedIncoming;
}

export function validateEditableDisplayName(
  value: string
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, error: 'Display name is required' };
  }
  if (trimmed.length > MAX_SELF_SERVE_DISPLAY_NAME_LENGTH) {
    return {
      ok: false,
      error: `Display name must be ${MAX_SELF_SERVE_DISPLAY_NAME_LENGTH} characters or fewer`,
    };
  }
  if (/[@＠]/u.test(trimmed)) {
    return { ok: false, error: 'Display name cannot contain @' };
  }
  if (!isSearchableDisplayName(trimmed) || !/[\p{L}\p{N}]/u.test(trimmed)) {
    return { ok: false, error: 'Enter a valid display name' };
  }
  return { ok: true, value: trimmed };
}

/**
 * Syncs `kilocode_users.google_user_name` from an interactive WorkOS SSO profile.
 * When `userEdited` is false, valid non-fallback IdP renames replace the stored name.
 * When `userEdited` is true, any searchable user-chosen name (including one matching an
 * email local part) is preserved; only non-searchable stored names are repaired.
 */
export function syncSsoDisplayName(
  existingName: unknown,
  incomingName: unknown,
  email?: string | null | readonly (string | null | undefined)[],
  options: { userEdited: boolean; incomingHandle?: string | null } = { userEdited: false }
): string | null {
  if (options.userEdited) {
    if (isSearchableDisplayName(existingName)) return null;
    return backfillSearchableDisplayName(existingName, incomingName, email, options.incomingHandle);
  }
  if (typeof incomingName !== 'string' || !isSearchableDisplayName(incomingName)) return null;
  const trimmedIncoming = incomingName.trim();
  if (isEmailLocalPartFallback(trimmedIncoming, email)) {
    return null;
  }
  if (
    typeof options.incomingHandle === 'string' &&
    options.incomingHandle.trim().length > 0 &&
    trimmedIncoming.toLowerCase() === options.incomingHandle.trim().toLowerCase()
  ) {
    return null;
  }
  const existingTrimmed = typeof existingName === 'string' ? existingName.trim() : '';
  if (existingTrimmed === trimmedIncoming) return null;
  return trimmedIncoming;
}
