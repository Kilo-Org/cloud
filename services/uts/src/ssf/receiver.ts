import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { IdentityStoreError } from '../db/client';
import type { IssuerJwksResult } from '../oidc-exchange/ssrf-jwks';
import { decodeUnverifiedOidcIssuer } from '../oidc-exchange/verify-jwt';
import { type MediaBodyRead, readMediaBody } from '../request-body';
import { jsonResponse } from '../responses';
import type { FeedPublish } from '../revocation/publish';
import { anonymousWriter, requestNetwork } from '../signin/network';
import { RETRY_AFTER_SECONDS } from '../subjects/operations';
import { SSF_SIGNAL } from '../subjects/revoke-store';
import type { OperationInput, OperationRow } from '../subjects/store';
import { peekWindowRetryAfter, type Window, windowRetryAfter } from '../windows';
import type { SsfTransmitter } from './config';
import {
  CAEP_ASSURANCE_LEVEL_CHANGE,
  CAEP_CREDENTIAL_CHANGE,
  CAEP_DEVICE_COMPLIANCE_CHANGE,
  CAEP_SESSION_REVOKED,
  CAEP_TOKEN_CLAIMS_CHANGE,
  RISC_ACCOUNT_CREDENTIAL_CHANGE_REQUIRED,
  RISC_ACCOUNT_DISABLED,
  RISC_ACCOUNT_PURGED,
  RISC_IDENTIFIER_CHANGED,
  RISC_SESSIONS_REVOKED,
  type SetErrorCode,
  type SetVerification,
  SSF_VERIFICATION,
  type VerifiedSet,
  verifySet,
} from './set';

/**
 * The OpenID Shared Signals Framework 1.0 push receiver (RFC 8935) for CAEP 1.0 and RISC 1.0
 * events. A trusted transmitter (`SSF_TRANSMITTERS`, src/ssf/config.ts) POSTs one signed SET per
 * request; an event that lowers trust or revokes/changes an account ends every browser and device
 * session, and an account-level compromise/disablement/purge/credential/identifier event revokes
 * every credential of the UTS accounts that subject names, through the subject operations and the
 * revocation feed. The answer is `202` for a valid SET, acted on or not, and
 * `400 { err, description }` for an invalid one.
 */
export const SSF_EVENTS_PATH = '/ssf/events';
/**
 * Receiver metadata path. SSF 1.0 §7.1 reserves `/.well-known/ssf-configuration` strictly for
 * Transmitters, so UTS publishes its receiver stream-setup metadata at `/ssf/receiver` instead.
 */
export const SSF_RECEIVER_METADATA_PATH = '/ssf/receiver';

/** The SSF delivery method URN of push delivery. */
const PUSH_DELIVERY_METHOD = 'urn:ietf:rfc:8935';
const MAX_SET_BYTES = 64 * 1024;
/**
 * Refused SETs one writer (an IPv4 address or an IPv6 /48, `anonymousWriter`) may send an isolate
 * a minute before every request from it answers `429`: a transmitter sends valid SETs, so only a
 * prober spends this, and its key fetches and signature checks stop with it. Accepted SETs and
 * store failures never count. A SET no cached key verifies does count when the forced key refresh
 * brings no fresh keys (it is cooling down or failed), though it answers `503`.
 */
const REFUSALS_PER_MINUTE = 30;
const SESSION_OPERATIONS = ['end-browser-sessions', 'end-device-sessions'] as const;
const REVOKE_OPERATIONS = ['revoke'] as const;

/** How a subject names its accounts: a provider subject, or a lower-case verified address. */
export type SubjectLookup = { kind: 'provider_subject' | 'email'; value: string };

export type SsfStore = {
  /** The accounts behind the transmitter's own sign-in methods that `lookup` names. */
  accounts(transmitter: SsfTransmitter, lookup: SubjectLookup): Promise<string[]>;
  /** Applies an ordered subject operation batch in bounded transactions, isolating subjects. */
  applyOperations(inputs: readonly OperationInput[]): Promise<OperationRow[]>;
  /**
   * Runs sequential store work over one shared connection inside the request's reuse scope,
   * ending the held connection when the scope settles. Optional for callers that open their own.
   */
  scope?<Result>(work: () => Promise<Result>): Promise<Result>;
  publish: FeedPublish;
};

export type SsfDeps = {
  environment: UtsEnvironment;
  /** The `aud` every SET names: this UTS issuer. */
  audience: string;
  transmitters: readonly SsfTransmitter[];
  jwks(issuer: string, forceRefresh: boolean): Promise<IssuerJwksResult>;
  /** Null until the identity store is bound: a SET that would end sessions answers 503. */
  store: SsfStore | null;
  /** Each writer's refused SETs this minute, per isolate (`REFUSALS_PER_MINUTE`). */
  refusals: Map<string, Window>;
  nowSeconds?: () => number;
};

const SimpleSubjectSchema = z.discriminatedUnion('format', [
  z.object({
    format: z.literal('email'),
    email: z
      .string()
      .max(320)
      .regex(/^[^@\s]+@[^@\s]+$/)
      .transform(email => email.toLowerCase()),
  }),
  z.object({
    format: z.literal('iss_sub'),
    iss: z.string().min(1).max(2048),
    sub: z.string().min(1).max(512),
  }),
  z.object({ format: z.literal('opaque'), id: z.string().min(1).max(512) }),
]);

/** RFC 9493 subject identifiers; a CAEP complex subject is read through its `user` member. */
const SubjectIdSchema = z.union([
  SimpleSubjectSchema,
  z.object({ format: z.literal('complex'), user: SimpleSubjectSchema }),
]);

const CredentialChangeSchema = z.object({
  credential_type: z.string().min(1),
  change_type: z.enum(['create', 'revoke', 'update', 'delete']),
});
const AssuranceLevelChangeSchema = z.object({
  namespace: z.string().min(1),
  current_level: z.string().min(1),
  change_direction: z.enum(['increase', 'decrease']).optional(),
});
const ComplianceStatusSchema = z.enum(['compliant', 'not-compliant']);
const DeviceComplianceChangeSchema = z.object({
  previous_status: ComplianceStatusSchema,
  current_status: ComplianceStatusSchema,
});
const TokenClaimsChangeSchema = z.object({
  claims: z
    .record(z.string().min(1), z.unknown())
    .refine(claims => Object.keys(claims).length > 0, 'claims must be non-empty'),
});
const RiscOptionalReasonSchema = z.object({
  reason: z.string().max(256).optional(),
});
const RiscIdentifierChangedSchema = z.object({
  'new-value': z.string().min(1).max(320).optional(),
});

const PhoneNumberSubjectSchema = z.union([
  z.object({ format: z.literal('phone_number') }),
  z.object({
    format: z.literal('complex'),
    user: z.object({ format: z.literal('phone_number') }),
  }),
]);
const VerificationSchema = z.object({ state: z.string().max(1024).optional() });

type Action =
  | { kind: 'revoke' }
  | { kind: 'end_sessions' }
  | { kind: 'ignore'; why: string }
  | { kind: 'invalid' };

const REVOKE: Action = { kind: 'revoke' };
const END_SESSIONS: Action = { kind: 'end_sessions' };
const INVALID: Action = { kind: 'invalid' };

/**
 * What an event asks of UTS. CAEP `session-revoked`, lowered assurance level, non-compliant
 * devices, `token-claims-change`, and RISC 1.0 `sessions-revoked` end the subject's sessions and
 * device grants; account compromise, disablement, purge, required credential change, a changed or
 * removed CAEP credential, and non-phone `identifier-changed` events revoke the subject's whole
 * credential set. A new credential, a raised level, a compliant device, `phone_number` identifier
 * changes, the stream verification event, and any other event type are accepted and change nothing.
 */
function actionOf({ eventType, event, subId }: VerifiedSet): Action {
  switch (eventType) {
    case CAEP_SESSION_REVOKED:
      return END_SESSIONS;
    case CAEP_CREDENTIAL_CHANGE: {
      const parsed = CredentialChangeSchema.safeParse(event);
      if (!parsed.success) return INVALID;
      return parsed.data.change_type === 'create'
        ? { kind: 'ignore', why: 'credential_created' }
        : REVOKE;
    }
    case CAEP_ASSURANCE_LEVEL_CHANGE: {
      const parsed = AssuranceLevelChangeSchema.safeParse(event);
      if (!parsed.success) return INVALID;
      return parsed.data.change_direction === 'decrease'
        ? END_SESSIONS
        : { kind: 'ignore', why: 'assurance_not_lowered' };
    }
    case CAEP_DEVICE_COMPLIANCE_CHANGE: {
      const parsed = DeviceComplianceChangeSchema.safeParse(event);
      if (!parsed.success) return INVALID;
      return parsed.data.current_status === 'not-compliant'
        ? END_SESSIONS
        : { kind: 'ignore', why: 'device_compliant' };
    }
    case CAEP_TOKEN_CLAIMS_CHANGE:
      return TokenClaimsChangeSchema.safeParse(event).success ? END_SESSIONS : INVALID;
    case RISC_ACCOUNT_DISABLED:
    case RISC_ACCOUNT_PURGED:
    case RISC_ACCOUNT_CREDENTIAL_CHANGE_REQUIRED:
      return RiscOptionalReasonSchema.safeParse(event).success ? REVOKE : INVALID;
    case RISC_SESSIONS_REVOKED:
      return RiscOptionalReasonSchema.safeParse(event).success ? END_SESSIONS : INVALID;
    case RISC_IDENTIFIER_CHANGED:
      if (!RiscIdentifierChangedSchema.safeParse(event).success) return INVALID;
      // RISC 1.0 §2.5 permits `phone_number` subjects; UTS only indexes email/provider subjects, so
      // accept and ignore phone_number subjects with 202 instead of answering 400 invalid_request.
      return PhoneNumberSubjectSchema.safeParse(subId).success
        ? { kind: 'ignore', why: 'unsupported_subject_format' }
        : REVOKE;
    case SSF_VERIFICATION:
      return VerificationSchema.safeParse(event).success
        ? { kind: 'ignore', why: 'verification' }
        : INVALID;
    default:
      return { kind: 'ignore', why: 'unsupported_event' };
  }
}

function normalizedIssuer(raw: string): string | null {
  try {
    return new URL(raw).toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * The lookup a subject names. An `iss_sub` subject of another issuer is outside the transmitter's
 * namespace, so it names no account here.
 */
function lookupOf(subject: z.infer<typeof SubjectIdSchema>, issuer: string): SubjectLookup | null {
  const simple = subject.format === 'complex' ? subject.user : subject;
  switch (simple.format) {
    case 'email':
      return { kind: 'email', value: simple.email };
    case 'opaque':
      return { kind: 'provider_subject', value: simple.id };
    case 'iss_sub':
      return normalizedIssuer(simple.iss) === issuer
        ? { kind: 'provider_subject', value: simple.sub }
        : null;
  }
}

/**
 * One stable operation id per transmitter, SET, operation and account (a UUIDv8 of their SHA-256),
 * so a retransmitted SET replays the stored operation instead of ending newer sessions.
 */
async function operationIdOf(...parts: string[]): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(parts.join('\u0000'))
  );
  const hex = Array.from(new Uint8Array(digest, 0, 16), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  const variant = ((Number.parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function log(fields: Record<string, unknown>) {
  console.info(JSON.stringify({ event: 'uts.ssf.set', ...fields }));
}

/** RFC 8935 section 2.4: an invalid SET answers `400` with its error code and a description. */
function setError(err: SetErrorCode, description: string): Response {
  return jsonResponse({ err, description }, 400);
}

function accepted(): Response {
  return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store' } });
}

/** A valid SET UTS cannot act on yet: the transmitter retries it (RFC 8935 section 2.3). */
function unavailable(): Response {
  return jsonResponse({ err: 'temporarily_unavailable', description: 'retry the SET later' }, 503, {
    'Retry-After': String(RETRY_AFTER_SECONDS),
  });
}

const BODY_PROBLEMS: Record<Exclude<MediaBodyRead['status'], 'ok'>, string> = {
  wrong_type: 'Content-Type must be application/secevent+jwt',
  too_large: 'the SET is larger than 64 KiB',
  unreadable: 'the SET could not be read',
};

async function applyEvent(
  set: VerifiedSet,
  transmitter: SsfTransmitter,
  deps: SsfDeps,
  operations: readonly OperationInput['operation'][]
): Promise<Response> {
  const subject = SubjectIdSchema.safeParse(set.subId);
  if (!subject.success) {
    return setError('invalid_request', 'sub_id is missing or names an unsupported subject format');
  }
  const lookup = lookupOf(subject.data, transmitter.issuer);
  if (lookup === null) {
    log({ outcome: 'ignored', why: 'foreign_subject', eventType: set.eventType });
    return accepted();
  }
  const store = deps.store;
  if (store === null) return unavailable();
  try {
    const apply = async () => {
      const accounts = await store.accounts(transmitter, lookup);
      const inputs: OperationInput[] = [];
      for (const account of accounts) {
        for (const operation of operations) {
          inputs.push({
            environment: deps.environment,
            workload: SSF_SIGNAL.workload,
            operation,
            operationId: await operationIdOf(transmitter.issuer, set.jti, operation, account),
            subject: account,
            reason: SSF_SIGNAL.reason,
            actor: SSF_SIGNAL.actor,
            sourceVersion: 0,
          });
        }
      }
      const rows = inputs.length === 0 ? [] : await store.applyOperations(inputs);
      return { accounts, rows };
    };
    // The scope ends the shared connection when it settles, before any feed Durable Object call.
    const { accounts, rows } = store.scope === undefined ? await apply() : await store.scope(apply);
    const entries = rows.flatMap(row => ('feedEntries' in row ? row.feedEntries : []));
    if ((await store.publish(entries)) === 'unpublished') return unavailable();
    log({
      outcome: operations === REVOKE_OPERATIONS ? 'subject_revoked' : 'sessions_ended',
      eventType: set.eventType,
      issuer: transmitter.issuer,
      accounts: accounts.length,
    });
    return accepted();
  } catch (error) {
    if (!(error instanceof IdentityStoreError)) throw error;
    console.error(
      JSON.stringify({
        event: 'uts.ssf.store_failed',
        failure: error.failure,
        sqlState: error.sqlState,
      })
    );
    // A permanent failure fails the same way on every retry, so it is no `503`.
    if (error.failure === 'permanent') {
      return jsonResponse(
        { err: 'internal_error', description: 'the SET could not be applied' },
        500
      );
    }
    return unavailable();
  }
}

/**
 * `POST /ssf/events`: one SET by RFC 8935 push delivery. A writer that spent its refusals waits
 * before its next SET is read; every `400` answer spends one, and so does a SET that failed
 * against the cached keys when their refresh brought no fresh ones.
 */
export async function handleSsfEvents(request: Request, deps: SsfDeps): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const writer = anonymousWriter(requestNetwork(request).clientIp) ?? 'unknown';
  const retryAfter = peekWindowRetryAfter(deps.refusals, REFUSALS_PER_MINUTE, writer, Date.now());
  // No log line here: a throttled flood must not become a log flood.
  if (retryAfter !== null) {
    return jsonResponse(
      { err: 'rate_limited', description: 'too many refused SETs; retry later' },
      429,
      { 'Retry-After': String(retryAfter) }
    );
  }
  const refuse = () => {
    windowRetryAfter(deps.refusals, REFUSALS_PER_MINUTE, writer, Date.now());
  };
  const response = await receiveSet(request, deps, refuse);
  if (response.status === 400) refuse();
  return response;
}

async function receiveSet(request: Request, deps: SsfDeps, refuse: () => void): Promise<Response> {
  const body = await readMediaBody(request, 'secevent', MAX_SET_BYTES);
  if (body.status !== 'ok') return setError('invalid_request', BODY_PROBLEMS[body.status]);
  const token = body.text.trim();
  const issuer = decodeUnverifiedOidcIssuer(token);
  if (issuer === null)
    return setError('invalid_request', 'the body is not a JWT naming its issuer');
  // The unverified `iss` only picks a configured transmitter, so an untrusted issuer never
  // causes a key fetch.
  const transmitter = deps.transmitters.find(candidate => candidate.issuer === issuer);
  if (transmitter === undefined) {
    return setError('invalid_issuer', 'the SET issuer is not a trusted transmitter');
  }
  const verify = (jwks: IssuerJwksResult['jwks']) =>
    verifySet(token, jwks, {
      issuer: transmitter.issuer,
      audience: deps.audience,
      nowSeconds: deps.nowSeconds?.(),
    });
  let verified: SetVerification;
  try {
    const initial = await deps.jwks(transmitter.issuer, false);
    verified = await verify(initial.jwks);
    if (!verified.ok && verified.refreshable && !initial.refreshed) {
      // The loader rejects while an upstream failure backs off, and answers the cached keys while
      // a forced refresh cools down.
      const refreshed = await deps.jwks(transmitter.issuer, true).catch(() => null);
      if (!refreshed?.refreshed) {
        // The SET may carry a just-rotated key, so the answer stays retryable; the writer still
        // pays for the check, or forged SETs would verify without limit through either window.
        refuse();
        log({ outcome: 'jwks_unavailable', issuer: transmitter.issuer });
        return unavailable();
      }
      verified = await verify(refreshed.jwks);
    }
  } catch {
    log({ outcome: 'jwks_unavailable', issuer: transmitter.issuer });
    return unavailable();
  }
  if (!verified.ok) {
    log({ outcome: 'rejected', err: verified.err, issuer: transmitter.issuer });
    return setError(verified.err, verified.description);
  }
  const action = actionOf(verified.set);
  switch (action.kind) {
    case 'invalid':
      return setError('invalid_request', 'the event payload is malformed');
    case 'ignore':
      log({ outcome: 'ignored', why: action.why, eventType: verified.set.eventType });
      return accepted();
    case 'revoke':
      return applyEvent(verified.set, transmitter, deps, REVOKE_OPERATIONS);
    case 'end_sessions':
      return applyEvent(verified.set, transmitter, deps, SESSION_OPERATIONS);
  }
}

/**
 * `GET /ssf/receiver`: what a transmitter needs to create a push stream to this SSF Receiver.
 * Served at `/ssf/receiver` (not `/.well-known/ssf-configuration`, which SSF 1.0 §7.1 reserves
 * for Transmitters). Every SET names `audience` (the UTS issuer) as its `aud`.
 */
export function ssfReceiverMetadata(issuer: string) {
  return {
    spec_version: '1_0',
    audience: issuer,
    delivery_methods_supported: [PUSH_DELIVERY_METHOD],
    delivery: { method: PUSH_DELIVERY_METHOD, endpoint_url: `${issuer}${SSF_EVENTS_PATH}` },
    events_supported: [
      CAEP_SESSION_REVOKED,
      CAEP_CREDENTIAL_CHANGE,
      CAEP_ASSURANCE_LEVEL_CHANGE,
      CAEP_DEVICE_COMPLIANCE_CHANGE,
      CAEP_TOKEN_CLAIMS_CHANGE,
      RISC_ACCOUNT_DISABLED,
      RISC_ACCOUNT_PURGED,
      RISC_ACCOUNT_CREDENTIAL_CHANGE_REQUIRED,
      RISC_IDENTIFIER_CHANGED,
      SSF_VERIFICATION,
    ],
  };
}
