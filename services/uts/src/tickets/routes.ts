import {
  type TicketRedemption,
  type TicketResponse,
  type UtsEnvironment,
  UTS_TICKET_LIFETIME_SECONDS,
  UTS_TICKETS_PATH,
  UtsAudienceSchema,
  UtsTicketPurposeSchema,
  UtsTicketResourceSchema,
  UTS_TICKET_SCOPE_MAPPING,
  audienceOfResource,
  resourceOriginOf,
  ticketMappingOfAudience,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import {
  SESSION_SYNC_LIVE_AUDIENCE,
  SESSION_SYNC_LIVE_PURPOSE,
  sessionSyncLiveResourceSchema,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { CONNECT_DEADLINE_MS, OPERATION_DEADLINE_MS } from '../db/client';
import type { UtsConfig } from '../env';
import { AUTHORITY_CALL_DEADLINE_MS } from '../sso-authority/ports';
import { windowRetryAfter } from '../windows';
import { requestFirstPartyClient } from '../oauth/clients';
import {
  classifyFailure,
  failureResponse,
  oauthError,
  temporarilyUnavailable,
} from '../oauth/errors';
import { readForm } from '../oauth/params';
import type { DpopNonceRead } from '../oauth/dpop-nonce';
import { firstPartyProof, replayedDpopProof } from '../oauth/proof';
import { grantError, required } from '../oauth/token-endpoint';
import { jsonResponse } from '../responses';
import { anonymousWriter, requestNetwork } from '../signin/network';
import {
  grantIdOfFirstPartyRefreshToken,
  isRandomCredential,
  randomCredential,
  sha256,
} from '../token/credentials';
import type { TicketAccess } from './store';

/**
 * One-time tickets (design 5.3): an opaque value for one audience, 60 seconds, consumed by its
 * first redemption. A browser that holds no token opens a stream, terminal, preview, dispatch or
 * download with a ticket that its backend minted.
 *
 * * `POST /tickets` mints one from the caller's first-party refresh grant with a DPoP proof for
 *   this URL, as a refresh does (design 5.4): one statement checks the grant and the key, records
 *   the proof's `jti`, stores the ticket's hash and writes the audit row. `resource` names the
 *   audience (RFC 8707 form), which must be one the grant's scopes name.
 * * Redemption is the audience's call through the `TicketRedeemer` entrypoint
 *   (src/tickets/redeemer.ts), never over the internet: only a listed caller may redeem, and only
 *   for its own audiences. One statement consumes the ticket and writes the audit row, and answers
 *   the account, grant and client it was minted for. Every ticket it cannot redeem answers the
 *   same `invalid_ticket`, so a caller learns nothing more.
 */

export type TicketDeps = {
  config: UtsConfig;
  tickets: TicketAccess;
  /** The request's DPoP server-nonce handling (src/oauth/dpop-nonce.ts); absent turns it off. */
  dpopNonce?: DpopNonceRead;
};

/**
 * Ticket requests one network (an IPv4 address or an IPv6 /48, as `anonymousWriter` counts it)
 * may send this isolate a minute before UTS reads the store. A ticket opens one stream, terminal
 * or preview, so a shared egress address sends more of them than of revocations; past the cap a
 * caller gets a 429 that cost no SQL and no Web read.
 */
const TICKET_ISSUES_PER_NETWORK = 120;
const ticketIssueWindows = new Map<string, { startedAt: number; count: number }>();

/** Null when the request's network may ask for a ticket now (and counts it); else the wait. */
export function ticketIssueRetryAfter(request: Request, now = Date.now()): number | null {
  const writer = anonymousWriter(requestNetwork(request).clientIp) ?? 'unknown';
  return windowRetryAfter(ticketIssueWindows, TICKET_ISSUES_PER_NETWORK, writer, now);
}

function ticketsUrl(config: UtsConfig): string {
  return `${config.endpoints.issuer}${UTS_TICKETS_PATH}`;
}

export async function handleTicketIssue(request: Request, deps: TicketDeps): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  const form = await readForm(request);
  if (form.status === 'invalid') return oauthError('invalid_request', 400, form.description);
  const { params } = form;
  const client = requestFirstPartyClient(params);
  if (client instanceof Response) return client;
  const token = required(params, 'refresh_token');
  if (token instanceof Response) return token;
  const purposeParam = required(params, 'purpose');
  if (purposeParam instanceof Response) return purposeParam;
  const purpose = UtsTicketPurposeSchema.safeParse(purposeParam);
  if (!purpose.success)
    return oauthError('invalid_request', 400, 'purpose is not a ticket purpose');
  const resourceParam = required(params, 'resource');
  if (resourceParam instanceof Response) return resourceParam;
  const audience = audienceOfResource(resourceParam, deps.config.environment);
  if (audience === null) return grantError('invalid_target');
  const resourceId = params.one('resource_id');
  if (resourceId.status === 'repeated')
    return oauthError('invalid_request', 400, 'resource_id repeats');
  const ticketResource =
    resourceId.status === 'present' ? UtsTicketResourceSchema.safeParse(resourceId.value) : null;
  if (ticketResource !== null && !ticketResource.success) {
    return oauthError('invalid_request', 400, 'resource_id is malformed');
  }
  if (
    audience === SESSION_SYNC_LIVE_AUDIENCE &&
    (purpose.data !== SESSION_SYNC_LIVE_PURPOSE ||
      !sessionSyncLiveResourceSchema.safeParse(ticketResource?.data).success)
  ) {
    return oauthError('invalid_request', 400, 'A role-bound live socket resource is required');
  }
  // An audience the ticket mapping names (a Cloud Agent stream, say) is no scope audience. Only a
  // client its `grant` entry lists mints one, the purpose must be the mapping's, the mapping's
  // service must run in this environment, the grant must hold the entry's registered scope, and
  // `org` names the organization the ticket opens. Any other audience takes no `org`.
  const mapping = ticketMappingOfAudience(audience);
  if (mapping !== null && !mapping.grant?.clients.includes(client.clientId)) {
    return grantError('invalid_target');
  }
  const grantScope = mapping?.grant?.scope ?? null;
  if (mapping !== null && mapping.purpose !== purpose.data) {
    return oauthError('invalid_request', 400, 'purpose is not the audience ticket purpose');
  }
  // A missing service is this environment's state, not the grant's: the answer is not one a client
  // reads as an ended grant (`invalid_grant`, `invalid_target`).
  if (mapping !== null && resourceOriginOf(deps.config.environment, mapping.service) === null) {
    return oauthError('invalid_request', 400, "the ticket's service is not in this environment");
  }
  const orgParam = params.one('org');
  if (orgParam.status === 'repeated') return oauthError('invalid_request', 400, 'org repeats');
  const org = orgParam.status === 'present' ? z.uuid().safeParse(orgParam.value) : null;
  if (org !== null && (!org.success || grantScope === null)) {
    return oauthError('invalid_request', 400, 'org is malformed or not accepted');
  }
  const grantId = grantIdOfFirstPartyRefreshToken(token);
  if (grantId === null) return grantError('invalid_grant');
  const retryAfter = ticketIssueRetryAfter(request);
  if (retryAfter !== null) {
    return oauthError('temporarily_unavailable', 429, undefined, {
      'Retry-After': String(retryAfter),
    });
  }
  const proof = await firstPartyProof(request, ticketsUrl(deps.config), deps.dpopNonce);
  if (proof instanceof Response) return proof;

  const ticket = randomCredential();
  try {
    const input = {
      environment: deps.config.environment,
      tokenHash: await sha256(token),
      grantId,
      clientId: client.clientId,
      proof,
      ticketHash: await sha256(ticket),
      purpose: purpose.data,
      audience,
      resource: ticketResource?.data ?? null,
    };
    const result = await deps.tickets(async store =>
      grantScope === null
        ? store.issue(input)
        : store.issueForScope({ ...input, scope: grantScope, orgId: org?.data ?? null })
    );
    if (result.outcome === 'dpop_replay') return replayedDpopProof();
    if (result.outcome === 'temporarily_unavailable') return temporarilyUnavailable();
    if (result.outcome === 'org_denied') {
      return oauthError('access_denied', 403, 'the organization does not allow this ticket');
    }
    if (result.outcome !== 'issued') return grantError(result.outcome);
    // A mapped ticket may expire before 60 seconds when its grant ends sooner. No full second
    // remaining: the stored ticket is unusable, and a retry mints a fresh one.
    const expiresIn =
      grantScope === null
        ? UTS_TICKET_LIFETIME_SECONDS
        : Math.floor((result.expiresAt.getTime() - Date.now()) / 1000);
    if (expiresIn < 1) return temporarilyUnavailable();
    const body: TicketResponse = {
      ticket,
      expires_in: Math.min(UTS_TICKET_LIFETIME_SECONDS, expiresIn),
      purpose: purpose.data,
      audience,
    };
    return jsonResponse(body, 200, { Pragma: 'no-cache' });
  } catch (error) {
    return failureResponse(error, 'tickets');
  }
}

/**
 * The Cloud Agent audiences the ticket scope mapping names for its three entry scopes, in
 * mapping order. A future mapping entry does not enroll itself here.
 */
const CLOUD_AGENT_NEXT_TICKET_AUDIENCES: readonly string[] = [
  UTS_TICKET_SCOPE_MAPPING['cloud-agent-next:stream'].audience,
  UTS_TICKET_SCOPE_MAPPING['cloud-agent-next:terminal'].audience,
  UTS_TICKET_SCOPE_MAPPING['cloud-agent-next:preview'].audience,
];

/**
 * The services that may redeem tickets, by the deployed name their service binding carries as
 * `props.caller`, with the audiences each may redeem for. A ticket opens one service, so a caller
 * redeems only tickets minted for its own audiences. Cloud Agent Next redeems its own three
 * audiences in production, and Session Sync redeems its live sockets' one-use tickets
 * in production; `test/repo` keeps every other config from
 * binding the redeemer. A listed caller still redeems nothing until a producer mints one of its
 * audiences a ticket, so listing it here changes no live behaviour.
 */
export const TICKET_REDEEMERS: Readonly<
  Record<UtsEnvironment, Readonly<Record<string, readonly string[]>>>
> = {
  production: {
    'cloud-agent-next': CLOUD_AGENT_NEXT_TICKET_AUDIENCES,
    'session-sync': [SESSION_SYNC_LIVE_AUDIENCE],
  },
  development: {
    'uts-ticket-test': ['gateway', 'kilo-chat', 'event-service'],
    'cloud-agent-next': CLOUD_AGENT_NEXT_TICKET_AUDIENCES,
    'session-sync-local': [SESSION_SYNC_LIVE_AUDIENCE],
  },
};

/**
 * `refused`: the caller is not a listed redeemer, the audience is not one of its own, or the
 * expected purpose or resource is malformed; no statement runs. `invalid_ticket`: unknown, used,
 * expired, minted for another audience, purpose or resource, or its grant ended; every such ticket
 * answers alike. `unavailable` and `failed`: a store failure that a retry can, or cannot, fix.
 */
export type TicketRedeemResult =
  | { status: 'redeemed'; redemption: TicketRedemption }
  | { status: 'refused' | 'invalid_ticket' | 'unavailable' | 'failed' };

/**
 * At most this many ticket redemptions of one isolate may reach the identity store at once; the
 * rest answer `unavailable` without opening a primary PostgreSQL connection.
 */
export const TICKET_REDEEM_IN_FLIGHT_CAP = 32;

/**
 * The longest outbound authority phase of one redemption: an organization-bound ticket reads its
 * membership and, when that policy requires SSO, its live authority in sequence, while the
 * ticket's own connection authority read runs alongside them. Each authority port call is bounded
 * by `AUTHORITY_CALL_DEADLINE_MS`.
 */
export const TICKET_REDEEM_AUTHORITY_MS = 2 * AUTHORITY_CALL_DEADLINE_MS;

/**
 * How long a redemption holds its in-flight slot at most: two separately bounded identity-store
 * phases (the ticket authority pre-read and the consuming transaction), the outbound authority
 * lookups between them, and one connect deadline of slack for timer scheduling. Workers cancels
 * work that outlives its request without running `finally`, so a lease older than this no longer
 * counts; keeping it past both store deadlines and the authority phase means a slow redemption
 * cannot release its slot while it may still hold a primary PostgreSQL connection.
 */
export const TICKET_REDEEM_LEASE_MS =
  2 * (CONNECT_DEADLINE_MS + OPERATION_DEADLINE_MS) +
  TICKET_REDEEM_AUTHORITY_MS +
  CONNECT_DEADLINE_MS;

/**
 * In-flight ticket redemptions of one isolate, as plain data: each lease is keyed by a number and
 * names when it started.
 */
export type TicketRedeemLimiter = {
  leases: Map<number, number>;
  nextLease: number;
};

export function ticketRedeemLimiter(): TicketRedeemLimiter {
  return { leases: new Map(), nextLease: 0 };
}

const TICKET_REDEEM_LIMITER = ticketRedeemLimiter();

/**
 * Redeems `ticket` for `audience` on behalf of the binding caller `caller` (null: no props). The
 * caller names the purpose and the resource (null: none) it opens, so a ticket minted for another
 * stream, terminal or download of the same service redeems nothing and stays usable for its own.
 */
export async function redeemTicket(
  deps: TicketDeps,
  caller: string | null,
  ticket: unknown,
  audience: unknown,
  purpose: unknown,
  resource: unknown,
  includeSourceExpiry = false,
  limiter: TicketRedeemLimiter = TICKET_REDEEM_LIMITER,
  now: number = Date.now()
): Promise<TicketRedeemResult> {
  const redeemers = TICKET_REDEEMERS[deps.config.environment];
  // An own property only: a name such as `constructor` is on every object's prototype.
  const allowed = caller !== null && Object.hasOwn(redeemers, caller) ? redeemers[caller] : null;
  const parsedAudience = UtsAudienceSchema.safeParse(audience);
  const parsedPurpose = UtsTicketPurposeSchema.safeParse(purpose);
  const parsedResource = UtsTicketResourceSchema.nullable().safeParse(resource);
  if (
    allowed === null ||
    !parsedAudience.success ||
    !allowed.includes(parsedAudience.data) ||
    !parsedPurpose.success ||
    !parsedResource.success ||
    (parsedAudience.data === SESSION_SYNC_LIVE_AUDIENCE &&
      (parsedPurpose.data !== SESSION_SYNC_LIVE_PURPOSE ||
        !sessionSyncLiveResourceSchema.safeParse(parsedResource.data).success))
  ) {
    console.error(JSON.stringify({ event: 'uts.tickets.redeem_refused', caller }));
    return { status: 'refused' };
  }
  if (typeof ticket !== 'string' || !isRandomCredential(ticket))
    return { status: 'invalid_ticket' };
  // A redemption whose Workers request was cancelled may never run its `finally`; drop its lapsed
  // lease before admission so it cannot permanently occupy a slot.
  for (const [lease, startedAt] of limiter.leases) {
    if (now - startedAt >= TICKET_REDEEM_LEASE_MS) limiter.leases.delete(lease);
  }
  if (limiter.leases.size >= TICKET_REDEEM_IN_FLIGHT_CAP) return { status: 'unavailable' };
  const lease = limiter.nextLease;
  limiter.nextLease += 1;
  limiter.leases.set(lease, now);
  try {
    const ticketHash = await sha256(ticket);
    const result = await deps.tickets(store =>
      store.redeem(
        deps.config.environment,
        ticketHash,
        parsedAudience.data,
        parsedPurpose.data,
        parsedResource.data
      )
    );
    if (result.outcome !== 'redeemed') return { status: 'invalid_ticket' };
    return {
      status: 'redeemed',
      redemption: {
        sub: result.accountId,
        sid: result.grantId,
        client_id: result.clientId,
        purpose: result.purpose,
        audience: parsedAudience.data,
        ...(result.resource === null ? {} : { resource: result.resource }),
        ...(result.orgId === null ? {} : { org: result.orgId }),
        ...(includeSourceExpiry && result.sourceExpiresAt !== undefined
          ? { sourceExpiresAt: result.sourceExpiresAt }
          : {}),
      },
    };
  } catch (error) {
    return {
      status: classifyFailure(error, 'tickets_redeem') === 'retryable' ? 'unavailable' : 'failed',
    };
  } finally {
    limiter.leases.delete(lease);
  }
}
