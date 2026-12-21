import {
  UTS_BROWSER_METHOD_ADD_HANDOFF_SECONDS,
  UtsOAuthProviderSchema,
  utsAppReturnPath,
  type UtsOAuthProvider,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { openContinuation, sealContinuation } from './continuation-seal';

/**
 * The sealed link-start handoff `/account/browser-sessions/method-add` answers (`kilo-web` only):
 * the gate pass it opened, the session and account that pass belongs to, the one provider the link
 * may start for, the app page the link returns to, and a 120-second expiry. AES-GCM under the
 * server seal key (`SIGNIN_EMAIL_HASH_KEY`) with its own purpose label, so no other sealed value
 * opens as one and no field can be changed. The start re-reads the session and the pass.
 */
const PURPOSE = 'uts.signin.link_handoff.v1';
/**
 * Upper bound on a sealed handoff: max-length claims (255-char accountId + 512-char returnPath +
 * UUIDs/metadata + AES-GCM IV/tag + base64url overhead) fit well within 2048 chars.
 */
const MAX_SEALED_LENGTH = 2048;
/** Small cross-isolate clock skew allowance so a just-sealed handoff is never rejected early. */
const HANDOFF_CLOCK_SKEW_MS = 5_000;

const LinkHandoffSchema = z.strictObject({
  gatePassId: z.uuid(),
  sessionId: z.uuid(),
  accountId: z.string().min(1).max(255),
  provider: UtsOAuthProviderSchema,
  returnPath: z.string().refine(value => utsAppReturnPath(value) === value),
  /** Unix milliseconds. */
  exp: z.number().int().positive(),
});
export type LinkHandoff = z.infer<typeof LinkHandoffSchema>;

export async function sealLinkHandoff(
  key: Uint8Array,
  claims: Omit<LinkHandoff, 'exp'>,
  nowMs: number
): Promise<{ sealed: string; expiresAtMs: number }> {
  const exp = nowMs + UTS_BROWSER_METHOD_ADD_HANDOFF_SECONDS * 1000;
  const value: LinkHandoff = { ...claims, exp };
  return { sealed: await sealContinuation(key, PURPOSE, JSON.stringify(value)), expiresAtMs: exp };
}

/** The handoff for `provider`, or null when it is malformed, altered, expired or for another. */
export async function openLinkHandoff(
  key: Uint8Array,
  sealed: string,
  provider: UtsOAuthProvider,
  nowMs: number
): Promise<LinkHandoff | null> {
  if (sealed.length === 0 || sealed.length > MAX_SEALED_LENGTH) return null;
  const plain = await openContinuation(key, PURPOSE, sealed);
  if (plain === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(plain);
  } catch {
    return null;
  }
  const parsed = LinkHandoffSchema.safeParse(json);
  if (!parsed.success) return null;
  const handoff = parsed.data;
  if (handoff.provider !== provider || handoff.exp <= nowMs) return null;
  // A handoff never outlives its fixed window (plus small cross-isolate clock skew tolerance).
  if (handoff.exp > nowMs + UTS_BROWSER_METHOD_ADD_HANDOFF_SECONDS * 1000 + HANDOFF_CLOCK_SKEW_MS) {
    return null;
  }
  return handoff;
}

/**
 * The stored return path of a link flow that `kilo-web` started: the app page behind a fixed
 * prefix no issuer return path (`returnPathOf`) ever carries, so the callback tells a Web link,
 * which returns to the app origin, from an issuer link, which returns on the issuer.
 */
const APP_LINK_PREFIX = '/.web-link';

export function appLinkReturnTo(returnPath: string): string {
  return `${APP_LINK_PREFIX}${returnPath}`;
}

/** The app page of a stored Web link return path, or null for any other stored path. */
export function readAppLinkReturnTo(stored: string): string | null {
  if (!stored.startsWith(`${APP_LINK_PREFIX}/`)) return null;
  const path = stored.slice(APP_LINK_PREFIX.length);
  return utsAppReturnPath(path);
}

/** The absolute app URL of a Web link's return page, with `params` set on its query. */
export function appLinkUrl(
  appOrigin: string,
  returnPath: string,
  params: Record<string, string>
): string {
  const url = new URL(returnPath, appOrigin);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url.toString();
}
