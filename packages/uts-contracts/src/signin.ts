import { z } from 'zod';
import { UTS_PREVIEW_TICKET_AUDIENCE, UTS_PREVIEW_TICKET_SCOPE } from './preview-session';
import { UtsAudienceSchema } from './token';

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
 * scope it reads that session with.
 */
export const UTS_TICKET_SCOPE_MAPPING: Readonly<Record<string, UtsTicketScopeMapping>> = {
  'cloud-agent-next:stream': {
    purpose: 'stream',
    audience: 'cloud-agent-stream',
    service: 'cloud-agent-next',
    grant: { clients: ['kilo-mobile'], scope: 'kilo-api:cloud-agent.sessions.read' },
  },
  'cloud-agent-next:terminal': {
    purpose: 'terminal',
    audience: 'cloud-agent-terminal',
    service: 'cloud-agent-next',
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

/** The mapping whose tickets open `audience`, or null when no mapping names it. */
export function ticketMappingOfAudience(audience: string): UtsTicketScopeMapping | null {
  return (
    Object.values(UTS_TICKET_SCOPE_MAPPING).find(mapping => mapping.audience === audience) ?? null
  );
}

/** The audience mapped to `scope`; the mapping stays the one authority for ticket audiences. */
function ticketAudienceOfScope(scope: string): string {
  const mapping = ticketMappingOfScope(scope);
  if (mapping === null) throw new Error(`UTS ticket scope ${scope} is not mapped`);
  return mapping.audience;
}

/** The wire audiences of Cloud Agent entry tickets, derived from `UTS_TICKET_SCOPE_MAPPING`. */
export const CLOUD_AGENT_STREAM_TICKET_AUDIENCE = ticketAudienceOfScope('cloud-agent-next:stream');
export const CLOUD_AGENT_TERMINAL_TICKET_AUDIENCE = ticketAudienceOfScope(
  'cloud-agent-next:terminal'
);
export const CLOUD_AGENT_PREVIEW_TICKET_AUDIENCE = ticketAudienceOfScope(UTS_PREVIEW_TICKET_SCOPE);

/**
 * The exact Cloud Agent object an entry ticket opens: one session's event stream, or one
 * server-issued PTY of one session. The Web app mints and the Worker redeems with the same value,
 * so a ticket for another session or PTY redeems nothing.
 */
export function cloudAgentEntryTicketResource(
  target:
    | { purpose: 'stream'; cloudAgentSessionId: string }
    | { purpose: 'terminal'; cloudAgentSessionId: string; ptyId: string }
): string {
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
