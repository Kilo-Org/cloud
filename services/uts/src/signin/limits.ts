import { jsonResponse } from '../responses';
import { type Window, windowRetryAfter } from '../windows';
import { anonymousWriter } from './network';

/**
 * The limit on anonymous sign-in writes (design 3, "Anonymous sign-in writes"): a passkey sign-in
 * challenge, a device authorization, and a provider, SSO or email sign-in start each store a row
 * (the email start also sends mail) before anyone is signed in, and so does a third-party client
 * metadata fetch of GET /authorize (an outbound fetch, then a client row). Each isolate allows one
 * anonymous writer (`anonymousWriter`: an IPv4 address or an IPv6 /48) a number of such writes per
 * minute, counted before the statement or fetch runs: 10 shared by the device authorization and
 * the provider and email starts; 60 SSO starts in their own window, because the staff of an org
 * that requires SSO often share one egress address; 60 IdP-initiated SSO starts (an employee's
 * tile click at their identity provider) in a window of their own, so a whole office opening the
 * app at once never uses up the address-form SSO starts and vice versa; 60 IdP connection lookups
 * (the confirmation card's read) in a window of their own, charged only for a request that names a
 * connection and is a GET from a browser that does not already hold its live session, so an
 * ordinary authorization request never spends it and a shared egress address never blocks a
 * completed WorkOS return; 60 IdP confirmation POSTs (a named connection's own form) in a window
 * of their own, charged on every same-origin POST, a matching session included, before that read,
 * and never for an ordinary request, so a bogus or oversized same-origin POST cannot read
 * PostgreSQL unthrottled or use up the GETs' window; 60 SSO-domain lookups in a window of their
 * own, so the email start's read before an SSO start never uses up the start itself (one optional
 * flow is one lookup and one start, never two starts); 60 passkey sign-in challenges for the
 * passkey button in their own window, because nothing else may use them up;
 * 30 of the page's passkey autofill challenges in a smaller window of their own, because the
 * autofill asks for one on every sign-in page view and ordinary page loads from a shared egress
 * must leave the button's 60 free; 30 create-card POSTs in a window of their own, so confirming a
 * sign-up never uses up a sign-in start; and two metadata fetches per IPv4 /24 or IPv6 /48,
 * separate from sign-in. Revocation and introspection each get 60 requests per writer before
 * reaching the identity store, in separate windows. Each of these gets 10 a minute in a window of
 * its own: email code and link entries, passkey sign-in verifications, session passkey challenges
 * (registration and step-up), native token settlements, create-card reads, and secret-CRUD ledger
 * lookups (counted per signed-in account, not per address).
 * The count is plain data in the isolate, like the PAT miss limit:
 * a caller spread over many isolates gets more, which the rows' short lives, the store's
 * per-writer cap on pending device codes and the pruning of unconsented clients
 * (the TypeScript third-party client row maintenance in `src/audit/outbox.ts`) bound.
 */
const ALLOWANCES = {
  shared: 10,
  sso: 60,
  sso_idp: 60,
  sso_lookup: 60,
  sso_connection_lookup: 60,
  sso_connection_confirm: 60,
  passkey: 60,
  passkey_autofill: 30,
  signup_ja4_bind: 20,
  signup_create: 30,
  client_metadata: 2,
  client_registration: 10,
  token_revoke: 60,
  token_introspect: 60,
  email_code_entry: 10,
  passkey_sign_in_verify: 10,
  passkey_session_challenge: 10,
  passkey_session_verify: 10,
  native_token: 10,
  secret_crud_lookup: 10,
  signup_card_read: 10,
  // Refused token exchanges only: a successful exchange or an in-flight device poll never
  // spends one. 120 a minute per writer bounds unauthenticated grant-probing load.
  token_exchange: 120,
  // Secret-CRUD confirmation page reads and starts, per writer: 60 a minute, apart from the
  // session passkey verify window the finish shares with generic step-up verifications.
  secret_crud_confirm: 60,
  // Passkey step-up page reads, per writer: 60 a minute before the session read reaches the
  // store, in a window of their own like the secret-CRUD confirmation page's.
  passkey_step_up_page: 60,
} as const;
const windows = new Map<string, Window>();

export type AnonymousWrite =
  | 'passkey_sign_in_challenge'
  | 'passkey_autofill_challenge'
  | 'device_authorization'
  | 'provider_sign_in_start'
  | 'sso_sign_in_start'
  | 'sso_idp_start'
  | 'sso_domain_lookup'
  | 'sso_connection_lookup'
  | 'sso_connection_confirm'
  | 'email_sign_in_start'
  | 'signup_ja4_bind'
  | 'signup_create'
  | 'client_metadata_fetch'
  | 'client_registration'
  | 'token_revoke'
  | 'token_introspect'
  | 'email_code_entry'
  | 'passkey_sign_in_verify'
  | 'passkey_session_challenge'
  | 'passkey_session_verify'
  | 'native_token'
  | 'secret_crud_lookup'
  | 'signup_card_read'
  | 'token_exchange'
  | 'secret_crud_confirm'
  | 'passkey_step_up_page';

const WINDOW_OF: Readonly<Record<AnonymousWrite, keyof typeof ALLOWANCES>> = {
  passkey_sign_in_challenge: 'passkey',
  passkey_autofill_challenge: 'passkey_autofill',
  device_authorization: 'shared',
  provider_sign_in_start: 'shared',
  sso_sign_in_start: 'sso',
  sso_idp_start: 'sso_idp',
  sso_domain_lookup: 'sso_lookup',
  sso_connection_lookup: 'sso_connection_lookup',
  sso_connection_confirm: 'sso_connection_confirm',
  email_sign_in_start: 'shared',
  signup_ja4_bind: 'signup_ja4_bind',
  signup_create: 'signup_create',
  client_metadata_fetch: 'client_metadata',
  client_registration: 'client_registration',
  token_revoke: 'token_revoke',
  token_introspect: 'token_introspect',
  email_code_entry: 'email_code_entry',
  passkey_sign_in_verify: 'passkey_sign_in_verify',
  passkey_session_challenge: 'passkey_session_challenge',
  passkey_session_verify: 'passkey_session_verify',
  native_token: 'native_token',
  secret_crud_lookup: 'secret_crud_lookup',
  signup_card_read: 'signup_card_read',
  token_exchange: 'token_exchange',
  secret_crud_confirm: 'secret_crud_confirm',
  passkey_step_up_page: 'passkey_step_up_page',
};

/** The token-exchange refusal window of one writer; a null address shares the `unknown` bucket. */
function tokenExchangeWindowKey(address: string | null): string {
  return `token_exchange:${anonymousWriter(address) ?? 'unknown'}`;
}

/** One writer's reserved slot, bound to the exact window object it was charged to. */
export type TokenExchangeRefusalReservation = {
  key: string;
  window: Window;
  released: boolean;
};

export type TokenExchangeReservation =
  | { allowed: true; reservation: TokenExchangeRefusalReservation }
  | { allowed: false; retryAfterSeconds: number };

/**
 * Reserves one slot of this writer's token-exchange refusal window at request entry, before any
 * awaited grant work: an allowed reservation holding the exact window it charged, else the
 * seconds until its window ends. The reservation is synchronous, so concurrent requests from
 * one writer cannot all pass a read-only pre-check before any refusal is charged: the 121st
 * concurrent entry is refused here. A null address takes the shared `unknown` bucket, exactly
 * like every other anonymous limit. A successful exchange (or any outcome that is not a
 * refusal) releases its reservation with `releaseTokenExchangeRefusal`; a refusal keeps it.
 */
export function reserveTokenExchangeRefusal(
  address: string | null,
  now = Date.now()
): TokenExchangeReservation {
  const retryAfter = anonymousWriteRetryAfter(address, 'token_exchange', now);
  if (retryAfter !== null) return { allowed: false, retryAfterSeconds: retryAfter };
  const key = tokenExchangeWindowKey(address);
  const window = windows.get(key);
  // The synchronous charge above just created or incremented this window, so it stands.
  if (window === undefined) throw new Error('token-exchange window missing after reservation');
  return { allowed: true, reservation: { key, window, released: false } };
}

/**
 * Releases one entry reservation a successful (or non-refusal) exchange took, unspending it.
 * Only the reservation's own window is decremented: a release that lands after that window
 * rolled over must not uncharge the writer's current window, and a second release is a no-op.
 */
export function releaseTokenExchangeRefusal(reservation: TokenExchangeRefusalReservation): void {
  if (reservation.released) return;
  reservation.released = true;
  if (windows.get(reservation.key) !== reservation.window) return;
  if (reservation.window.count > 0) reservation.window.count -= 1;
  if (reservation.window.count === 0) windows.delete(reservation.key);
}

/**
 * The seconds until this writer's token-exchange refusal window ends, without counting this
 * request; null while the writer may still exchange. A refusal window of 120 refused exchanges
 * a minute per writer refuses the next exchange before any grant statement runs.
 */
export function tokenExchangeRetryAfter(address: string | null, now = Date.now()): number | null {
  const key = tokenExchangeWindowKey(address);
  const current = windows.get(key);
  if (current === undefined || now - current.startedAt >= 60_000) return null;
  if (current.count < ALLOWANCES.token_exchange) return null;
  return Math.min(60, Math.max(1, Math.ceil((current.startedAt + 60_000 - now) / 1000)));
}

/**
 * Null when the writer of `address` may write now (and counts the write); otherwise the seconds
 * until its window ends, logged as an auth action that stored nothing. Requests without a
 * connecting address share one window.
 */
export function anonymousWriteRetryAfter(
  address: string | null,
  action: AnonymousWrite,
  now = Date.now()
): number | null {
  const allowance = WINDOW_OF[action];
  const writer =
    (action === 'client_metadata_fetch' || action === 'client_registration') &&
    address !== null &&
    !address.includes(':')
      ? `${address.slice(0, address.lastIndexOf('.'))}.0/24`
      : (anonymousWriter(address) ?? 'unknown');
  const key = `${allowance}:${writer}`;
  const retryAfter = windowRetryAfter(windows, ALLOWANCES[allowance], key, now);
  if (retryAfter === null) return null;
  console.log(
    JSON.stringify({ event: 'auth_action', action, outcome: 'rate_limited', stored: false })
  );
  return retryAfter;
}

/** `anonymousWriteRetryAfter` for the JSON calls: null, or the 429 to answer. */
export function anonymousWriteRefusal(
  address: string | null,
  action: AnonymousWrite,
  now = Date.now()
): Response | null {
  const retryAfter = anonymousWriteRetryAfter(address, action, now);
  if (retryAfter === null) return null;
  return jsonResponse({ error: 'rate_limited' }, 429, { 'Retry-After': String(retryAfter) });
}

/** The Play Integrity decodes one isolate spares the unauthenticated native email start a minute. */
const EMAIL_START_PLAY_DECODES = 60;
/** One isolate's Play Integrity decodes of the native email start, over one minute. */
const emailStartDecodes = new Map<string, Window>();

/**
 * Counts one Play Integrity decode of the unauthenticated native email start; false once this
 * isolate spent its minute's 60. The decode's Google quota is shared with the code exchange, which
 * a signed-in app owns, so a flood of email starts must never starve `POST /token`'s own decodes.
 */
export function emailStartPlayDecodeAllowed(now = Date.now()): boolean {
  if (windowRetryAfter(emailStartDecodes, EMAIL_START_PLAY_DECODES, '', now) === null) return true;
  console.log(
    JSON.stringify({
      event: 'auth_action',
      action: 'email_start_play_decode',
      outcome: 'rate_limited',
      stored: false,
    })
  );
  return false;
}
