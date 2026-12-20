import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { IdentityStoreError } from '../db/client';
import type { JwksDocument } from '../oidc-exchange/ssrf-jwks';
import { decodeUnverifiedOidcIssuer } from '../oidc-exchange/verify-jwt';
import { type MediaBodyRead, readMediaBody } from '../request-body';
import { jsonResponse } from '../responses';
import type { FeedPublish } from '../revocation/publish';
import { anonymousWriter, requestNetwork } from '../signin/network';
import { RETRY_AFTER_SECONDS } from '../subjects/operations';
import { SSF_SIGNAL } from '../subjects/revoke-store';
import type { OperationInput, OperationRow } from '../subjects/store';
import { type Window, windowRetryAfter } from '../windows';
import type { SsfTransmitter } from './config';
import {
  CAEP_ASSURANCE_LEVEL_CHANGE,
  CAEP_CREDENTIAL_CHANGE,
  CAEP_DEVICE_COMPLIANCE_CHANGE,
  CAEP_SESSION_REVOKED,
  type SetErrorCode,
  type SetVerification,
  SSF_VERIFICATION,
  type VerifiedSet,
  verifySet,
} from './set';

/**
 * The OpenID Shared Signals Framework 1.0 push receiver (RFC 8935) for CAEP 1.0 events. A trusted
 * transmitter (`SSF_TRANSMITTERS`, src/ssf/config.ts) POSTs one signed SET per request; a CAEP
 * event that lowers trust in a subject ends every browser and device session of the UTS accounts
 * that subject names, through the subject operations and the revocation feed. The answer is
 * `202` for a valid SET, acted on or not, and `400 { err, description }` for an invalid one.
 */
export const SSF_EVENTS_PATH = '/ssf/events';
export const SSF_CONFIGURATION_PATH = '/.well-known/ssf-configuration';

/** The SSF delivery method URN of push delivery. */
const PUSH_DELIVERY_METHOD = 'urn:ietf:rfc:8935';
const MAX_SET_BYTES = 64 * 1024;
/**
 * Refused SETs one writer (an IPv4 address or an IPv6 /48, `anonymousWriter`) may send an isolate
 * a minute before every request from it answers `429`: a transmitter sends valid SETs, so only a
 * prober spends this, and its key fetches and signature checks stop with it. Accepted SETs and
 * retryable failures never count.
 */
const REFUSALS_PER_MINUTE = 30;
const WINDOW_MS = 60_000;
const SESSION_OPERATIONS = ['end-browser-sessions', 'end-device-sessions'] as const;

/** How a subject names its accounts: a provider subject, or a lower-case verified address. */
export type SubjectLookup = { kind: 'provider_subject' | 'email'; value: string };

export type SsfStore = {
  /** The accounts behind the transmitter's own sign-in methods that `lookup` names. */
  accounts(transmitter: SsfTransmitter, lookup: SubjectLookup): Promise<string[]>;
  /** Applies each subject operation in order, over one identity-store connection. */
  applyOperations(inputs: readonly OperationInput[]): Promise<OperationRow[]>;
  publish: FeedPublish;
  /** Runs the database phase in the request's connection reuse scope, when one is supplied. */
  scope?<Result>(work: () => Promise<Result>): Promise<Result>;
};

export type SsfDeps = {
  environment: UtsEnvironment;
  /** The `aud` every SET names: this UTS issuer. */
  audience: string;
  transmitters: readonly SsfTransmitter[];
  jwks(issuer: string, forceRefresh: boolean): Promise<JwksDocument>;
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
const VerificationSchema = z.object({ state: z.string().max(1024).optional() });

type Action = { kind: 'end_sessions' } | { kind: 'ignore'; why: string } | { kind: 'invalid' };

const END_SESSIONS: Action = { kind: 'end_sessions' };
const INVALID: Action = { kind: 'invalid' };

/**
 * What an event asks of UTS. A revoked session, a changed or removed credential, a lowered
 * assurance level and a device out of compliance end the subject's sessions; a new credential, a
 * raised level, a compliant device, the stream verification event and any other event type are
 * accepted and change nothing.
 */
function actionOf({ eventType, event }: VerifiedSet): Action {
  switch (eventType) {
    case CAEP_SESSION_REVOKED:
      return END_SESSIONS;
    case CAEP_CREDENTIAL_CHANGE: {
      const parsed = CredentialChangeSchema.safeParse(event);
      if (!parsed.success) return INVALID;
      return parsed.data.change_type === 'create'
        ? { kind: 'ignore', why: 'credential_created' }
        : END_SESSIONS;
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

async function endSessions(
  set: VerifiedSet,
  transmitter: SsfTransmitter,
  deps: SsfDeps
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
    const applyDatabase = async () => {
      const accounts = await store.accounts(transmitter, lookup);
      const inputs: OperationInput[] = [];
      for (const account of accounts) {
        for (const operation of SESSION_OPERATIONS) {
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
    const { accounts, rows } =
      store.scope === undefined ? await applyDatabase() : await store.scope(applyDatabase);
    const entries = rows.flatMap(row => ('feedEntries' in row ? row.feedEntries : []));
    if ((await store.publish(entries)) === 'unpublished') return unavailable();
    log({
      outcome: 'sessions_ended',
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

/** The seconds until the writer's refusal window ends once it is spent; null while it is not. */
function refusalRetryAfter(refusals: Map<string, Window>, writer: string, now: number) {
  const current = refusals.get(writer);
  if (current === undefined || now - current.startedAt >= WINDOW_MS) return null;
  if (current.count < REFUSALS_PER_MINUTE) return null;
  return Math.min(60, Math.max(1, Math.ceil((current.startedAt + WINDOW_MS - now) / 1000)));
}

/**
 * `POST /ssf/events`: one SET by RFC 8935 push delivery. A writer that spent its refusals waits
 * before its next SET is read; every `400` answer spends one.
 */
export async function handleSsfEvents(request: Request, deps: SsfDeps): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const writer = anonymousWriter(requestNetwork(request).clientIp) ?? 'unknown';
  const retryAfter = refusalRetryAfter(deps.refusals, writer, Date.now());
  // No log line here: a throttled flood must not become a log flood.
  if (retryAfter !== null) {
    return jsonResponse(
      { err: 'rate_limited', description: 'too many refused SETs; retry later' },
      429,
      { 'Retry-After': String(retryAfter) }
    );
  }
  const response = await receiveSet(request, deps);
  if (response.status === 400) {
    windowRetryAfter(deps.refusals, REFUSALS_PER_MINUTE, writer, Date.now());
  }
  return response;
}

async function receiveSet(request: Request, deps: SsfDeps): Promise<Response> {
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
  const verify = async (forceRefresh: boolean) =>
    verifySet(token, await deps.jwks(transmitter.issuer, forceRefresh), {
      issuer: transmitter.issuer,
      audience: deps.audience,
      nowSeconds: deps.nowSeconds?.(),
    });
  let verified: SetVerification;
  try {
    verified = await verify(false);
    if (!verified.ok && verified.refreshable) verified = await verify(true);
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
    case 'end_sessions':
      return endSessions(verified.set, transmitter, deps);
  }
}

/**
 * `GET /.well-known/ssf-configuration`: what a transmitter needs to create a push stream to this
 * receiver. `delivery` and `events_supported` reuse the SSF stream configuration member names;
 * every SET names this issuer as its `aud`.
 */
export function ssfConfiguration(issuer: string) {
  return {
    spec_version: '1_0',
    issuer,
    delivery_methods_supported: [PUSH_DELIVERY_METHOD],
    delivery: { method: PUSH_DELIVERY_METHOD, endpoint_url: `${issuer}${SSF_EVENTS_PATH}` },
    events_supported: [
      CAEP_SESSION_REVOKED,
      CAEP_CREDENTIAL_CHANGE,
      CAEP_ASSURANCE_LEVEL_CHANGE,
      CAEP_DEVICE_COMPLIANCE_CHANGE,
      SSF_VERIFICATION,
    ],
  };
}
