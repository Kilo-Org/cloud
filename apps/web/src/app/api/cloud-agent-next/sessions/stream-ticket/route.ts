import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { utsSignedOrganizationId } from '@/lib/trpc/uts-signed-organization';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  verifyUserOwnsSessionV2ByCloudAgentId,
  verifyOrgOwnsSessionV2ByCloudAgentId,
} from '@/lib/cloud-agent/session-ownership';
import { signStreamTicket } from '@/lib/cloud-agent/stream-ticket';
import { EntryTicketRefusal, mintUtsEntryTicket } from '@/lib/cloud-agent/uts-entry-ticket';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import * as z from 'zod';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  CLOUD_AGENT_STREAM_TICKET_PATH,
  streamTicketRequestSchema,
} from '@kilocode/cloud-agent-sdk';

const streamTicketSchema = streamTicketRequestSchema.extend({
  // A UUID is case-insensitive; the canonical lowercase spelling is the one the database stores.
  organizationId: z
    .string()
    .transform(value => value.toLowerCase())
    .pipe(z.uuid())
    .optional(),
});

function handleTRPCError(error: unknown): NextResponse {
  if (error instanceof TRPCError) {
    const statusCode = error.code === 'UNAUTHORIZED' ? 401 : error.code === 'FORBIDDEN' ? 403 : 500;
    return NextResponse.json({ error: error.message }, { status: statusCode });
  }

  captureException(error, {
    tags: { source: 'cloud-agent-next-stream-ticket' },
  });
  return NextResponse.json({ error: 'An unexpected error occurred' }, { status: 500 });
}

/**
 * Get a stream ticket for WebSocket authentication (cloud-agent-next).
 *
 * Creates a short-lived JWT ticket that can be used to authenticate
 * a WebSocket connection to the cloud-agent-next stream endpoint.
 *
 * Uses cli_sessions_v2 table for session ownership verification.
 *
 * Supports both personal and organization contexts:
 * - Personal: verifies the user owns the session
 * - Organization: verifies the user owns the session and is a current org member
 *
 * The ticket includes:
 * - type: 'stream_ticket' to identify ticket type
 * - userId: The authenticated user's ID
 * - kiloSessionId: The CLI session ID for audit/tracing
 * - cloudAgentSessionId: The cloud-agent session ID for WebSocket routing
 * - organizationId: (optional) The organization context for the session
 * - nonce: Random UUID for replay protection
 *
 * Ticket expires in 60 seconds to limit replay window.
 */
async function postStreamTicketHandler(request: Request) {
  try {
    // A personal grant may act for the session's organization: its ownership check also reads
    // current membership. A signed organization is the only organization context the gate can
    // verify, and any verified bound credential must match the ticket's target.
    const signedOrganizationId = await utsSignedOrganizationId(
      request.headers.get('authorization')
    );
    const auth = await getUserFromAuth({
      adminOnly: false,
      requestHeaders: request.headers,
      uts: {
        scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
        ...(signedOrganizationId === undefined ? {} : { organizationId: signedOrganizationId }),
      },
    });
    const { user, authFailedResponse, signedOrganizationId: verifiedOrganizationId } = auth;

    if (authFailedResponse) {
      return authFailedResponse;
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON in request body' }, { status: 400 });
    }

    const validation = streamTicketSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        {
          error: 'Invalid request',
          details: validation.error.issues.map(issue => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        { status: 400 }
      );
    }

    const { cloudAgentSessionId, organizationId } = validation.data;
    if (verifiedOrganizationId !== undefined && verifiedOrganizationId !== organizationId) {
      return NextResponse.json(
        { error: 'Organization does not match the ticket target' },
        { status: 403 }
      );
    }

    const sessionOwnership = await (organizationId
      ? verifyOrgOwnsSessionV2ByCloudAgentId(db, organizationId, user.id, cloudAgentSessionId)
      : verifyUserOwnsSessionV2ByCloudAgentId(db, user.id, cloudAgentSessionId));

    if (!sessionOwnership) {
      return NextResponse.json(
        {
          error: organizationId
            ? 'Organization does not own this session'
            : 'Session not found or access denied',
        },
        { status: 403 }
      );
    }

    // Ownership and current membership come first, so a caller outside the organization learns
    // only that the session is not theirs and never reads the organization's SSO policy. Only a
    // caller the organization already admitted answers to its live SSO policy before either a
    // UTS entry ticket or a legacy stream ticket is minted. A policy read that fails is
    // retryable, never open.
    if (organizationId !== undefined) {
      try {
        // Non-UTS credentials carry browser SSO provenance as top-level auth fields; translate
        // them into the browserSso context so the organization's live policy sees it (or sees an
        // unproven session when neither provenance is present). UTS bearer credentials keep their
        // own utsInteractiveSso context and grant-based admission.
        await assertOrganizationSso(
          auth.userBearerFamily === 'uts'
            ? auth
            : {
                ...auth,
                browserSso: {
                  ...(auth.ssoSourceOrganizationId === undefined
                    ? {}
                    : { ssoOrganizationId: auth.ssoSourceOrganizationId }),
                  ...(auth.browserSessionSsoOrganization === undefined
                    ? {}
                    : { workosOrganizationId: auth.browserSessionSsoOrganization }),
                },
              },
          organizationId
        );
      } catch (error) {
        if (!(error instanceof TRPCError)) throw error;
        const forbidden = error.code === 'FORBIDDEN';
        return NextResponse.json(
          // A 403 here is the organization's SSO policy, not a missing
          // session: name it distinctly so clients never treat a
          // still-waiting ask as answered or gone.
          forbidden ? { error: 'sso_required', message: error.message } : { error: error.message },
          {
            status: forbidden ? 403 : 503,
            headers: { 'Cache-Control': 'no-store' },
          }
        );
      }
    }

    try {
      return NextResponse.json(
        await mintUtsEntryTicket({
          headers: request.headers,
          userId: user.id,
          organizationId,
          target: { purpose: 'stream', cloudAgentSessionId },
          auth,
        }),
        { headers: { 'Cache-Control': 'no-store' } }
      );
    } catch (error) {
      if (!(error instanceof EntryTicketRefusal)) throw error;
      // Installed mobile, extension and harness builds hold no UTS browser session yet. They keep
      // the legacy ticket until those builds drain; a refusal that names a revoked or mismatched
      // session stays final.
      if ((error.status === 401 || error.status === 410) && auth.scopedUtsBrowserSession !== true) {
        return NextResponse.json(
          await signStreamTicket({
            userId: user.id,
            kiloSessionId: sessionOwnership.kiloSessionId,
            cloudAgentSessionId,
            ...(organizationId === undefined ? {} : { organizationId }),
            ...(auth.utsGrant === undefined
              ? {}
              : {
                  utsGrantId: auth.utsGrant.sid,
                  utsGrantIssuedAt: auth.utsGrant.issuedAt,
                  utsGrantExpiresAt: auth.utsGrant.expiresAt,
                  utsGrantKid: auth.utsGrant.kid,
                }),
          })
        );
      }
      return NextResponse.json(
        { error: error.message },
        {
          status: error.status,
          headers: {
            'Cache-Control': 'no-store',
            ...(error.retryAfterSeconds === null
              ? {}
              : { 'Retry-After': String(error.retryAfterSeconds) }),
          },
        }
      );
    }
  } catch (error) {
    return handleTRPCError(error);
  }
}

export const POST = withRestTiming(CLOUD_AGENT_STREAM_TICKET_PATH, postStreamTicketHandler);
