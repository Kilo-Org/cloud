import { z } from 'zod';
import { UTS_PREVIEW_TICKET_AUDIENCE, UTS_PREVIEW_TICKET_SCOPE } from './preview-session';
import {
  CLOUD_AGENT_STREAM_TICKET_SCOPE,
  CLOUD_AGENT_TERMINAL_TICKET_SCOPE,
  KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE,
} from './scopes';
import { UtsAudienceSchema } from './token';

/** The admin secrets destination a sign-in or step-up returns to. */
export const ADMIN_SECRETS_PATH = '/admin/secrets';
/** The admin secrets production tab destination UTS recovery links return to. */
export const ADMIN_SECRETS_PRODUCTION_PATH = '/admin/secrets?tab=production';
/** The admin signing-keys page destination a sign-in or step-up returns to. */
export const ADMIN_SIGNING_KEYS_PATH = '/admin/signing-keys';
/** The admin read-proxy page, a step-up-gated staff surface. */
export const ADMIN_READ_PROXY_PATH = '/admin/read-proxy';

/**
 * The exact admin destinations a sign-in callback may return to. Web's callback allowlist
 * matches these exact spellings; any other `/admin/*` path is not a sign-in destination.
 */
export const ADMIN_SIGN_IN_CALLBACK_PATHS = [
  ADMIN_SECRETS_PATH,
  ADMIN_SECRETS_PRODUCTION_PATH,
  ADMIN_SIGNING_KEYS_PATH,
] as const;

/** The admin path prefixes that mint step-up-gated staff tokens. */
export const ADMIN_STEP_UP_PATHS = [
  ADMIN_SECRETS_PATH,
  ADMIN_READ_PROXY_PATH,
  ADMIN_SIGNING_KEYS_PATH,
] as const;

/** The query parameter an external recovery surface sets to require re-authentication. */
export const REAUTH_REQUIRED_PARAM = 'reauth_required';
/** The only query value that means re-authentication is required. */
export const REAUTH_REQUIRED_VALUE = '1';
/** The admin secrets production-tab recovery path with the re-auth flag set. */
export const PRODUCTION_SECRETS_REAUTH_PATH = `${ADMIN_SECRETS_PRODUCTION_PATH}&${REAUTH_REQUIRED_PARAM}=${REAUTH_REQUIRED_VALUE}`;

/** Whether the search string carries the re-authentication recovery flag. */
export function reauthRequiredFromSearch(search: string): boolean {
  return new URLSearchParams(search).get(REAUTH_REQUIRED_PARAM) === REAUTH_REQUIRED_VALUE;
}

/** Sets the re-authentication recovery flag on an admin return URL. */
export function markReauthRequired(url: URL): URL {
  url.searchParams.set(REAUTH_REQUIRED_PARAM, REAUTH_REQUIRED_VALUE);
  return url;
}

/** `search` without the reauth flag, keeping every other parameter and the fragment. */
export function scrubbedReauthUrl(pathname: string, search: string, hash: string): string {
  const params = new URLSearchParams(search);
  params.delete(REAUTH_REQUIRED_PARAM);
  const rest = params.toString();
  return `${pathname}${rest === '' ? '' : `?${rest}`}${hash}`;
}

/**
 * The sign-in surface of the mint Worker on the issuer origin (design 5.1, 5.4, 5.14): the passkey
 * ceremonies of the sign-in pages, the RFC 8628 device grant and the one-time tickets.
 */

/** RFC 8628 section 3.1: the device authorization endpoint. */
export const UTS_DEVICE_AUTHORIZATION_PATH = '/device_authorization';
/** RFC 8628 section 3.3: the page where the user enters the user code and approves the device. */
export const UTS_DEVICE_VERIFICATION_PATH = '/device';
/** The approval page's decision, a JSON POST from that page. */
export const UTS_DEVICE_DECISION_PATH = '/device/decision';
/** The approval page's same-origin form for ending the issuer session. */
export const UTS_DEVICE_SIGN_OUT_PATH = '/device/sign-out';
/** The approval pages' same-origin form that ends the issuer session and signs in again. */
export const UTS_SWITCH_ACCOUNT_PATH = '/signin/switch-account';

/** The passkey pages' JSON calls: ceremony options, then the authenticator's response. */
export const UTS_PASSKEY_OPTIONS_PATH = '/signin/passkey/options';
export const UTS_PASSKEY_VERIFY_PATH = '/signin/passkey/verify';
/**
 * The issuer page a handle-backed session visits to prove a fresh passkey for a
 * step-up-gated mint (a staff token) whose session authenticated another way first.
 */
export const UTS_PASSKEY_STEP_UP_PATH = '/signin/passkey/step-up';
/** The secret-CRUD approval confirmation page and its JSON calls (STS Step 14). */
export const UTS_SECRET_CRUD_CONFIRM_PATH = '/confirm/secret-crud';
export const UTS_SECRET_CRUD_CONFIRM_START_PATH = '/confirm/secret-crud/start';
export const UTS_SECRET_CRUD_CONFIRM_FINISH_PATH = '/confirm/secret-crud/finish';

/** The page where a signed-in user adds a passkey. */
export const UTS_PASSKEYS_PAGE_PATH = '/signin/passkeys';
/**
 * The page where a signed-in user sees the third-party apps holding a consent and withdraws one
 * (design 5.9); the withdrawal is a same-origin form POST to the same path.
 */
export const UTS_APPS_PAGE_PATH = '/signin/apps';
/** The page where a signed-in user adds an OAuth sign-in method (Tier A `method_add`). */
export const UTS_SIGN_IN_METHODS_PAGE_PATH = '/signin/methods';
/** The one script of the sign-in pages. */
export const UTS_SIGNIN_SCRIPT_PATH = '/signin/assets/signin.js';

/**
 * A WorkOS Connection id (`conn_…`): the selector WorkOS appends as `connection_id` when an
 * employee clicks the app's tile in their identity provider (the Initiate Login URI). Only the
 * shape is checked here; the issuer decides whether the connection is one its synced SSO
 * authority serves.
 */
export const WorkosConnectionIdSchema = z.string().regex(/^conn_[A-Za-z0-9]{6,64}$/);

/**
 * The sign-in page's "Use another sign-in method" signal on an authorization URL: the page must
 * show the method picker, never reuse the issuer session the browser already holds. The signal
 * grants nothing; it only suppresses the silent reuse of a live session.
 */
export const UTS_SIGNIN_CHOICE_PARAM = 'choose_method';

/**
 * One-time tickets: minted from a first-party grant at this path, redeemed once by their audience
 * through the mint Worker's `TicketRedeemer` entrypoint.
 */
export const UTS_TICKETS_PATH = '/tickets';

/** Design 5.3: a one-time ticket lives 60 seconds and is consumed by its first redemption. */
export const UTS_TICKET_LIFETIME_SECONDS = 60;

/** Prefer ES384, with ES256 for authenticators that only support P-256. */
export const PASSKEY_REGISTRATION_ALGORITHMS = [-35, -7];

/** A passkey ceremony's challenge lifetime; the browser timeout matches it but grants nothing. */
export const UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS = 300;

/** The relying party name every passkey ceremony displays for this deployment. */
export const PASSKEY_RP_NAME = 'Kilo';

/** The production web app origin, the relying-party host for production passkeys. */
export const PRODUCTION_APP_URL = 'https://app.kilo.ai';

/** The production web app host (`new URL(PRODUCTION_APP_URL).host`). */
export const PRODUCTION_APP_HOST = 'app.kilo.ai';

/**
 * WebAuthn transports a registration response may report. Kept here with the response contracts
 * so web, the issuer service, and mobile accept the same set.
 */
export const WEBAUTHN_TRANSPORTS = [
  'ble',
  'hybrid',
  'internal',
  'nfc',
  'usb',
  'smart-card',
  'cable',
] as const;

/** A base64url member: non-empty text, bounded so a bad body cannot force large work. */
const WebAuthnBase64Url = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(8192);

/** A field a native bridge (iOS `react-native-passkeys`) reports as null when absent. */
export function optionalNativeField<T extends z.ZodType>(schema: T) {
  return schema.nullish().transform(value => value ?? undefined);
}

export const AuthenticatorAttachmentSchema = optionalNativeField(
  z.enum(['platform', 'cross-platform'])
);

/** Extension outputs stay opaque; a native bridge's null means none. */
export const ClientExtensionResultsSchema = z
  .looseObject({})
  .nullish()
  .transform(value => value ?? {});

/**
 * The authenticator's attestation, as the platform's WebAuthn API or a native bridge returns it.
 * A null or missing `rawId` reads as the `id`, absent optional members are omitted from the
 * output, and any unknown member fails the parse.
 */
export const RegistrationResponseSchema = z
  .strictObject({
    id: WebAuthnBase64Url,
    rawId: WebAuthnBase64Url.nullish(),
    type: z.literal('public-key'),
    authenticatorAttachment: AuthenticatorAttachmentSchema,
    clientExtensionResults: ClientExtensionResultsSchema,
    response: z.strictObject({
      clientDataJSON: WebAuthnBase64Url,
      attestationObject: WebAuthnBase64Url,
      authenticatorData: optionalNativeField(WebAuthnBase64Url),
      transports: optionalNativeField(z.array(z.enum(WEBAUTHN_TRANSPORTS)).max(8)),
      publicKeyAlgorithm: optionalNativeField(z.number().int()),
      publicKey: optionalNativeField(WebAuthnBase64Url),
    }),
  })
  .transform(credential => ({
    id: credential.id,
    rawId: credential.rawId ?? credential.id,
    type: credential.type,
    ...(credential.authenticatorAttachment === undefined
      ? {}
      : { authenticatorAttachment: credential.authenticatorAttachment }),
    clientExtensionResults: credential.clientExtensionResults,
    response: {
      clientDataJSON: credential.response.clientDataJSON,
      attestationObject: credential.response.attestationObject,
      ...(credential.response.authenticatorData === undefined
        ? {}
        : { authenticatorData: credential.response.authenticatorData }),
      ...(credential.response.transports === undefined
        ? {}
        : { transports: credential.response.transports }),
      ...(credential.response.publicKeyAlgorithm === undefined
        ? {}
        : { publicKeyAlgorithm: credential.response.publicKeyAlgorithm }),
      ...(credential.response.publicKey === undefined
        ? {}
        : { publicKey: credential.response.publicKey }),
    },
  }));

/**
 * The authenticator's assertion, as the platform's WebAuthn API or a native bridge returns it.
 * `rawId` null or missing reads as the `id`; a null `attestationObject` is stripped; an empty or
 * null `userHandle` means none; absent optional members are omitted from the output. Any other
 * unknown member fails the parse.
 */
export const AuthenticationResponseSchema = z
  .strictObject({
    id: WebAuthnBase64Url,
    rawId: WebAuthnBase64Url.nullish(),
    type: z.literal('public-key'),
    authenticatorAttachment: AuthenticatorAttachmentSchema,
    clientExtensionResults: ClientExtensionResultsSchema,
    response: z.strictObject({
      clientDataJSON: WebAuthnBase64Url,
      authenticatorData: WebAuthnBase64Url,
      signature: WebAuthnBase64Url,
      userHandle: WebAuthnBase64Url.or(z.literal(''))
        .nullish()
        .transform(value => (value === '' || value === null ? undefined : value)),
      attestationObject: z.null().optional(),
    }),
  })
  .transform(credential => ({
    id: credential.id,
    rawId: credential.rawId ?? credential.id,
    type: credential.type,
    ...(credential.authenticatorAttachment === undefined
      ? {}
      : { authenticatorAttachment: credential.authenticatorAttachment }),
    clientExtensionResults: credential.clientExtensionResults,
    response: {
      clientDataJSON: credential.response.clientDataJSON,
      authenticatorData: credential.response.authenticatorData,
      signature: credential.response.signature,
      ...(credential.response.userHandle === undefined
        ? {}
        : { userHandle: credential.response.userHandle }),
    },
  }));

/**
 * The header a step-up ceremony names its context (`staff` or `device`) on. Header names are
 * case-insensitive; this spelling is the one the sign-in pages' script has always sent.
 */
export const UTS_PASSKEY_STEP_UP_CONTEXT_HEADER = 'X-UTS-Step-Up-Context';

/** An email sign-in challenge's lifetime: its row, its cookie and its message text. */
export const UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS = 600;

/** RFC 8628 section 3.2. */
export const DeviceAuthorizationResponseSchema = z.strictObject({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.url(),
  verification_uri_complete: z.url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive(),
});
export type DeviceAuthorizationResponse = z.infer<typeof DeviceAuthorizationResponseSchema>;

/** What a ticket opens on its audience. `sign_in` is not minted from a grant. */
export const UTS_TICKET_PURPOSES = [
  'stream',
  'terminal',
  'preview',
  'dispatch',
  'download',
] as const;
export const UtsTicketPurposeSchema = z.enum(UTS_TICKET_PURPOSES);
export type UtsTicketPurpose = z.infer<typeof UtsTicketPurposeSchema>;

/**
 * What one browser-session ticket scope mints: the ticket's purpose and audience, and `service`,
 * the deployed service that must run in the environment. `grant`, when present, lets a
 * first-party grant of one of `clients` mint the same ticket at `POST /tickets`, while the grant
 * holds `scope`, an ordinary registered scope that already reads the object the ticket opens.
 */
export type UtsTicketScopeMapping = {
  purpose: UtsTicketPurpose;
  audience: string;
  service: string;
  grant?: { clients: readonly string[]; scope: string };
};

/**
 * The browser-session ticket scopes (contract C3), the one authority for them. A ticket's audience
 * is the service route that redeems it, which is not the service itself: a
 * `cloud-agent-next:stream` scope mints a `cloud-agent-stream` ticket. These scopes are not in
 * `UTS_SCOPE_REGISTRY`, so no bearer token ever carries them; a scope that is not listed here
 * mints no ticket. The mobile app's grant mints a stream ticket while it holds the session read
 * scope it reads that session with, and a terminal ticket while it holds the session write scope
 * it creates that terminal with.
 */
export const UTS_TICKET_SCOPE_MAPPING: Readonly<Record<string, UtsTicketScopeMapping>> = {
  [CLOUD_AGENT_STREAM_TICKET_SCOPE]: {
    purpose: 'stream',
    audience: 'cloud-agent-stream',
    service: 'cloud-agent-next',
    grant: { clients: ['kilo-mobile'], scope: KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE },
  },
  [CLOUD_AGENT_TERMINAL_TICKET_SCOPE]: {
    purpose: 'terminal',
    audience: 'cloud-agent-terminal',
    service: 'cloud-agent-next',
    grant: { clients: ['kilo-mobile'], scope: 'kilo-api:cloud-agent.sessions.write' },
  },
  [UTS_PREVIEW_TICKET_SCOPE]: {
    purpose: 'preview',
    audience: UTS_PREVIEW_TICKET_AUDIENCE,
    service: 'cloud-agent-next',
  },
};

/** What `scope` mints, or null when it mints no browser-session ticket. */
export function ticketMappingOfScope(scope: string): UtsTicketScopeMapping | null {
  return Object.hasOwn(UTS_TICKET_SCOPE_MAPPING, scope)
    ? (UTS_TICKET_SCOPE_MAPPING[scope] ?? null)
    : null;
}

function ticketAudienceOfScope(scope: string): string {
  const mapping = ticketMappingOfScope(scope);
  if (mapping === null) throw new Error(`No ticket mapping for ${scope}`);
  return mapping.audience;
}

/** The Cloud Agent stream entry-ticket audience, derived from the canonical scope mapping. */
export const CLOUD_AGENT_STREAM_TICKET_AUDIENCE = ticketAudienceOfScope(
  CLOUD_AGENT_STREAM_TICKET_SCOPE
);

/** The Cloud Agent terminal entry-ticket audience, derived from the canonical scope mapping. */
export const CLOUD_AGENT_TERMINAL_TICKET_AUDIENCE = ticketAudienceOfScope(
  CLOUD_AGENT_TERMINAL_TICKET_SCOPE
);

/** The mapping whose tickets open `audience`, or null when no mapping names it. */
export function ticketMappingOfAudience(audience: string): UtsTicketScopeMapping | null {
  return (
    Object.values(UTS_TICKET_SCOPE_MAPPING).find(mapping => mapping.audience === audience) ?? null
  );
}

/** The Cloud Agent entry-ticket target; the Web app mints and the Worker redeems it. */
export type CloudAgentEntryTicketTarget =
  | { purpose: 'stream'; cloudAgentSessionId: string }
  | { purpose: 'terminal'; cloudAgentSessionId: string; ptyId: string };

export function cloudAgentEntryTicketScopeAndAudience(
  purpose: CloudAgentEntryTicketTarget['purpose']
): { scope: string; audience: string } {
  const scope =
    purpose === 'stream' ? CLOUD_AGENT_STREAM_TICKET_SCOPE : CLOUD_AGENT_TERMINAL_TICKET_SCOPE;
  return { scope, audience: ticketAudienceOfScope(scope) };
}

/** The exact Cloud Agent object an entry ticket opens: one session stream, or one PTY of it. */
export function cloudAgentEntryTicketResource(target: CloudAgentEntryTicketTarget): string {
  return target.purpose === 'stream'
    ? `stream:${target.cloudAgentSessionId}`
    : `terminal:${target.cloudAgentSessionId}:${target.ptyId}`;
}

/** The service object a ticket opens, such as a session id: visible ASCII, at most 256. */
export const UtsTicketResourceSchema = z.string().regex(/^[\x21-\x7e]{1,256}$/);

export const TicketResponseSchema = z.strictObject({
  ticket: z.string().min(1),
  expires_in: z.number().int().positive(),
  purpose: UtsTicketPurposeSchema,
  audience: UtsAudienceSchema,
});
export type TicketResponse = z.infer<typeof TicketResponseSchema>;

/**
 * A redeemed ticket: the account it was minted for (`sub`), the grant (`sid`) and client it was
 * minted from, and the organization that grant is bound to.
 */
export const TicketRedemptionSchema = z.strictObject({
  sub: z.string().min(1),
  sid: z.uuid(),
  client_id: z.string().min(1),
  purpose: UtsTicketPurposeSchema,
  audience: UtsAudienceSchema,
  resource: UtsTicketResourceSchema.optional(),
  org: z.uuid().optional(),
  sourceExpiresAt: z.number().int().positive().optional(),
});
export type TicketRedemption = z.infer<typeof TicketRedemptionSchema>;

/**
 * What the `TicketRedeemer` entrypoint answers: the redemption UTS consumed, or one of its four
 * bare refusals (`refused`: the caller is no listed redeemer for the audience; `invalid_ticket`:
 * unknown, used, expired, revoked, or minted for another target; `unavailable`/`failed`: a store
 * failure). Strict, so a redeemer that adds a field is a contract breach at the caller's boundary.
 */
export const TicketRedeemResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('redeemed'), redemption: TicketRedemptionSchema }),
  z.strictObject({ status: z.literal('refused') }),
  z.strictObject({ status: z.literal('invalid_ticket') }),
  z.strictObject({ status: z.literal('unavailable') }),
  z.strictObject({ status: z.literal('failed') }),
]);
export type TicketRedeemResult = z.infer<typeof TicketRedeemResultSchema>;
