import type en from './locales/en.json';
import { ACCOUNT_SECURITY_EVENTS, type AccountSecurityEvent } from './push-data';
import { type InternalDispatchSecurityFindingRequest } from './rpc-schemas';

/**
 * Every dotted leaf path the English push catalog defines, e.g. `'generic.title'`
 * or `'generic.body.securityFinding'`.
 *
 * The catalog import is type-only, so this module and the `./schemas` entry
 * still load no locale catalog at runtime, while a key `en.json` no longer
 * defines is a compile error rather than a silent lookup miss.
 */
export type PushCatalogKey<T = typeof en> = {
  [K in keyof T & string]: T[K] extends string ? K : `${K}.${PushCatalogKey<T[K]>}`;
}[keyof T & string];

/** A catalog section whose own title line lives at `<section>.title`. */
type PushCatalogTitleSection<Path extends string = PushCatalogKey> =
  Path extends `${infer Section}.title` ? Section : never;

/** The content-free product name, the title every unnamed push shows. */
export const GENERIC_PUSH_TITLE_KEY = 'generic.title' satisfies PushCatalogKey;

/** The one catalog entry that carries a session title, whoever sends the push. */
const SESSION_TITLE_KEY = 'session.title' satisfies PushCatalogKey;

/** The payload key the security-lifecycle producer sends. */
export const SECURITY_LIFECYCLE_I18N_KEY = 'internal.securityLifecycle';

/** The payload key the agent-session notification producer sends. */
export const AGENT_SESSION_NOTIFICATION_I18N_KEY = 'agentSession.notification';

/** The payload key the session-ready producer sends. */
export const SESSION_READY_I18N_KEY = 'sessionReady';

/** The leaf of the generic body the security-lifecycle notice reads. */
export const SECURITY_LIFECYCLE_BODY_LEAF = 'securityUpdate';

/** The one catalog entry the security-lifecycle push reads its body from. */
const SECURITY_LIFECYCLE_BODY_KEY =
  `generic.body.${SECURITY_LIFECYCLE_BODY_LEAF}` satisfies PushCatalogKey;

/** The security-finding kinds the internal dispatch producer can send. */
type SecurityFindingNotificationKind = InternalDispatchSecurityFindingRequest['notificationKind'];

/**
 * The catalog entry that carries each security-finding kind's title. A push
 * names its title key in `i18nKey`.
 */
export const SECURITY_FINDING_PUSH_TITLE_KEYS = {
  new_finding: 'internal.securityFindingNew',
  sla_warning: 'internal.securityFindingSlaWarning',
  sla_breach: 'internal.securityFindingSlaBreach',
} as const satisfies Record<SecurityFindingNotificationKind, PushCatalogTitleSection>;

/** The one catalog entry the three security-finding kinds read their body from. */
export const SECURITY_FINDING_PUSH_BODY_KEY =
  'internal.securityFinding.body' satisfies PushCatalogKey;

/** The leaf of the generic body an account-security notice reads. */
export const ACCOUNT_SECURITY_BODY_LEAF = 'accountSecurity';

/**
 * The catalog entry that titles each account-security notice: the title names
 * what happened to the account.
 */
export const ACCOUNT_SECURITY_PUSH_TITLE_KEYS = {
  passkey_added: 'internal.accountSecurity.passkeyAdded.title',
  passkey_removed: 'internal.accountSecurity.passkeyRemoved.title',
  sign_in_method_linked: 'internal.accountSecurity.signInMethodLinked.title',
  sign_in_method_unlinked: 'internal.accountSecurity.signInMethodUnlinked.title',
  device_sign_in_approved: 'internal.accountSecurity.deviceSignInApproved.title',
  api_key_reset: 'internal.accountSecurity.apiKeyReset.title',
  browser_sessions_revoked: 'internal.accountSecurity.browserSessionsRevoked.title',
  device_session_revoked: 'internal.accountSecurity.deviceSessionRevoked.title',
  sign_in_reset_by_support: 'internal.accountSecurity.signInResetBySupport.title',
  new_sign_in: 'internal.accountSecurity.newSignIn.title',
} as const satisfies Record<AccountSecurityEvent, PushCatalogKey>;

/**
 * What an account-security notice can say about where the action came from.
 * For the owner's own action the device label and the approximate location
 * are each optional, so the body has one sentence per combination rather than
 * a template with an empty hole in it. A device sign-in whose requesting
 * device named itself has its own sentence that attributes the name to the
 * device. An action Kilo support took names support and nothing about the
 * staff member's request.
 */
export const ACCOUNT_SECURITY_PUSH_CONTEXTS = [
  'deviceAndLocation',
  'device',
  'location',
  'unknown',
  'selfNamedDevice',
  'support',
] as const;
export type AccountSecurityPushContext = (typeof ACCOUNT_SECURITY_PUSH_CONTEXTS)[number];

/** The catalog entry that carries each context's body line, shared by every event. */
export const ACCOUNT_SECURITY_PUSH_BODY_KEYS = {
  deviceAndLocation: 'internal.accountSecurity.body.deviceAndLocation',
  device: 'internal.accountSecurity.body.device',
  location: 'internal.accountSecurity.body.location',
  unknown: 'internal.accountSecurity.body.unknown',
  selfNamedDevice: 'internal.accountSecurity.body.selfNamedDevice',
  support: 'internal.accountSecurity.body.support',
} as const satisfies Record<AccountSecurityPushContext, PushCatalogKey>;

/**
 * The `i18nKey` an account-security push names: one per event and context
 * pair. It is not a catalog entry itself; the shared maps below resolve it to
 * the event's title and the context's body.
 */
export function accountSecurityPushI18nKey(
  event: AccountSecurityEvent,
  context: AccountSecurityPushContext
): string {
  return `accountSecurity:${event}:${context}`;
}

const ACCOUNT_SECURITY_PUSH_KEY_PAIRS = ACCOUNT_SECURITY_EVENTS.flatMap(event =>
  ACCOUNT_SECURITY_PUSH_CONTEXTS.map(context => ({
    i18nKey: accountSecurityPushI18nKey(event, context),
    title: ACCOUNT_SECURITY_PUSH_TITLE_KEYS[event],
    body: ACCOUNT_SECURITY_PUSH_BODY_KEYS[context],
  }))
);

/**
 * The shared title entry of each push kind, by the `i18nKey` the push names.
 *
 * A kind joins this map when the copy it shows is shared across contexts: the
 * security lifecycle notice announces the product name, and both session kinds
 * announce the session title. Each account-security event also joins here so
 * its event-specific title is shared across contexts. Every other kind keeps
 * its own `<i18nKey>.title`.
 */
const SHARED_TITLE_KEYS: ReadonlyMap<string, PushCatalogKey> = new Map([
  [SECURITY_LIFECYCLE_I18N_KEY, GENERIC_PUSH_TITLE_KEY],
  [AGENT_SESSION_NOTIFICATION_I18N_KEY, SESSION_TITLE_KEY],
  [SESSION_READY_I18N_KEY, SESSION_TITLE_KEY],
  ...ACCOUNT_SECURITY_PUSH_KEY_PAIRS.map(pair => [pair.i18nKey, pair.title] as const),
]);

/**
 * The shared body entry of each push kind, by the `i18nKey` the push names.
 *
 * The three security-finding kinds differ only in their title line, so they
 * read one body entry. The lifecycle notice states a status change, which is
 * the generic security-update sentence. Each account-security event also joins
 * here, reading its context's body entry shared across events. Every other kind
 * keeps its own `<i18nKey>.body`.
 */
const SHARED_BODY_KEYS: ReadonlyMap<string, PushCatalogKey> = new Map([
  [SECURITY_LIFECYCLE_I18N_KEY, SECURITY_LIFECYCLE_BODY_KEY],
  ...Object.values(SECURITY_FINDING_PUSH_TITLE_KEYS).map(
    titleKey => [titleKey, SECURITY_FINDING_PUSH_BODY_KEY] as const
  ),
  ...ACCOUNT_SECURITY_PUSH_KEY_PAIRS.map(pair => [pair.i18nKey, pair.body] as const),
]);

/**
 * The catalog key a push reads its title line from. A push names one `i18nKey`
 * and the runtime appends no suffix of its own, so most kinds keep the title
 * under `<i18nKey>.title` and the kinds in `SHARED_TITLE_KEYS` read the shared
 * entry.
 */
export function pushTitleCatalogKey(i18nKey: string): string {
  return SHARED_TITLE_KEYS.get(i18nKey) ?? `${i18nKey}.title`;
}

/**
 * The catalog key a push reads its body line from. A push names one `i18nKey`
 * and the runtime appends no suffix of its own, so most kinds keep the body
 * under `<i18nKey>.body` and the kinds in `SHARED_BODY_KEYS` read the shared
 * entry.
 */
export function pushBodyCatalogKey(i18nKey: string): string {
  return SHARED_BODY_KEYS.get(i18nKey) ?? `${i18nKey}.body`;
}
