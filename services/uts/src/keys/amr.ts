import type { AuthMethod } from '../signin/store';

/**
 * Every value of the IANA Authentication Method Reference Values registry (RFC 8176 section 2,
 * plus `pop` from OpenID Connect EAP ACR Values 1.0), in registry order.
 */
export const RFC8176_AMR_VALUES = [
  'face',
  'fpt',
  'geo',
  'hwk',
  'iris',
  'kba',
  'mca',
  'mfa',
  'otp',
  'pin',
  'pop',
  'pwd',
  'rba',
  'retina',
  'sc',
  'sms',
  'swk',
  'tel',
  'user',
  'vbm',
  'wia',
] as const;
export type Rfc8176Amr = (typeof RFC8176_AMR_VALUES)[number];

/**
 * What each UTS sign-in method proves in registered words. A passkey assertion always requires
 * WebAuthn user verification (src/signin/passkey), so it is a multi-factor proof of possession of
 * a key that may be synced or device-bound (`pop`, not `hwk`). An emailed code or link is a
 * one-time password. A federated sign-in (`oauth`, `sso`, `native`) has no registered value, and
 * neither do the `device_grant`, `access_code` and `legacy_session` markers, so they add nothing
 * rather than an unregistered word. Only `passkey` emits `mfa` (from its own WebAuthn user
 * verification plus possession); combining multiple other methods never synthesizes `mfa`, since an
 * emailed code and a federated sign-in are not independent factors UTS can attest.
 */
const RFC8176_OF_METHOD: Readonly<Record<AuthMethod, readonly Rfc8176Amr[]>> = {
  oauth: [],
  sso: [],
  email_link: ['otp'],
  email_code: ['otp'],
  passkey: ['mfa', 'pop', 'user'],
  device_grant: [],
  native: [],
  access_code: [],
  legacy_session: [],
};
const RFC8176_BY_METHOD: ReadonlyMap<string, readonly Rfc8176Amr[]> = new Map(
  Object.entries(RFC8176_OF_METHOD)
);

/**
 * The ID Token `amr` for a sign-in's UTS methods: registered values only, unique, in registry
 * order. Empty when no method maps, and the ID Token then omits the claim (OIDC Core 2). Access
 * tokens keep the UTS methods, which Kilo services read.
 */
export function rfc8176AmrOf(methods: readonly string[]): Rfc8176Amr[] {
  const values = new Set(methods.flatMap(method => RFC8176_BY_METHOD.get(method) ?? []));
  return RFC8176_AMR_VALUES.filter(value => values.has(value));
}
