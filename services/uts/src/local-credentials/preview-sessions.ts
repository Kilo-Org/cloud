import {
  PreviewSessionInspectSchema,
  PreviewSessionIssueSchema,
  PreviewSessionVerifySchema,
  UTS_PREVIEW_PARENT_ISSUED_AT_HEADER,
  UTS_PREVIEW_PARENT_SID_HEADER,
  UTS_PREVIEW_SESSION_ISSUE_SCOPE,
  UTS_PREVIEW_SESSION_PATH,
  UTS_PREVIEW_SESSION_PREFIX,
  UTS_PREVIEW_SESSION_VERIFY_SCOPE,
  UTS_PREVIEW_TICKET_AUDIENCE,
  previewTicketResource,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { errorFields } from '../audit/maintenance';
import { byteaParameter } from '../bff/session-queries';
import { createIdentityStoreSession } from '../db/client';
import { resolvePersonalDomainSsoMode } from '../grants/personal-domain-sso-mode';
import {
  noPersonalGrantSso,
  resolvePersonalGrantSso,
  type PersonalGrantSso,
} from '../grants/personal-sso';
import { jsonResponse } from '../responses';
import { previewSessionAuthorityTarget, ticketAuthorityTarget } from '../sso-authority/prefetch';
import {
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type OrgAuthority,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import { ticketEligibility } from '../tickets/predicates';
import { randomCredential, sha256 } from '../token/credentials';
import {
  localCredentialRefused,
  localCredentialUnavailable,
  readLocalCredentialRequest,
  type LocalCredentialDeps,
} from './request';
import {
  inspectPreviewEntry,
  issuePreviewSession,
  verifyPreviewSession,
} from './preview-session-store';

type PreviewSessionOperation = 'inspect' | 'issue' | 'verify';
type PreviewSessionStage =
  | 'crypto'
  | 'target_lookup'
  | 'authority'
  | 'inspect_entry'
  | 'issue_session'
  | 'verify_session';

export async function handlePreviewSessionRequest(request: Request, deps: LocalCredentialDeps) {
  const issue = new URL(request.url).pathname === UTS_PREVIEW_SESSION_PATH;
  const read = await readLocalCredentialRequest(
    request,
    issue ? UTS_PREVIEW_SESSION_ISSUE_SCOPE : UTS_PREVIEW_SESSION_VERIFY_SCOPE,
    deps
  );
  if (read instanceof Response) return read;
  const { body, connectionString } = read;
  const personalMode = resolvePersonalDomainSsoMode(deps.config.personalDomainSsoMode);
  const resolveTargetAuthority = async (target: {
    accountId: string;
    orgId: string | null;
    connection: string | null;
    primaryEmail?: string | null;
    sessionId?: string | null;
  }): Promise<{
    authority: OrgAuthorityAnswer | null;
    sessionSso: OrgAuthority | null | undefined;
    personal: PersonalGrantSso;
  }> => {
    if (target.orgId === null) {
      if (target.sessionId === null) {
        return { authority: null, sessionSso: undefined, personal: noPersonalGrantSso };
      }
      const personal = await resolvePersonalGrantSso(
        deps.ports,
        {
          accountId: target.accountId,
          orgId: null,
          ssoConnectionId: target.connection,
          primaryEmail: target.primaryEmail ?? null,
        },
        personalMode
      );
      return { authority: null, sessionSso: personal.sessionSso, personal };
    }
    const [authority, sessionSso] = await Promise.all([
      resolveOrgAuthorityOrNull(deps.ports, target.accountId, target.orgId),
      target.sessionId === null
        ? Promise.resolve(undefined)
        : target.connection === null
          ? Promise.resolve(null)
          : ssoAuthorityForConnection(deps.ports.sso, target.connection),
    ]);
    return { authority, sessionSso, personal: noPersonalGrantSso };
  };
  const needsOutboundAuthority = (target: {
    orgId: string | null;
    connection: string | null;
    primaryEmail?: string | null;
    sessionId?: string | null;
  }): boolean =>
    target.orgId !== null
      ? true
      : target.sessionId === null
        ? false
        : target.connection !== null || (target.primaryEmail ?? null) !== null;
  let operation: PreviewSessionOperation = issue ? 'inspect' : 'verify';
  let stage: PreviewSessionStage = 'crypto';
  try {
    if (issue) {
      const parsed = z
        .union([PreviewSessionInspectSchema, PreviewSessionIssueSchema])
        .safeParse(body);
      if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);
      operation = 'target' in parsed.data ? 'inspect' : 'issue';
      stage = 'crypto';
      const ticketHash = byteaParameter(await sha256(parsed.data.ticket));
      if ('target' in parsed.data) {
        const resource = previewTicketResource(parsed.data.target);
        stage = 'target_lookup';
        const session = createIdentityStoreSession(connectionString, deps.context);
        const owner = await session.scope(async () => {
          const target = await session.access(store =>
            store.drizzle(db => ticketAuthorityTarget(db, ticketHash))
          );
          if (target === null) return null;
          const eligibility = ticketEligibility(target, {
            audience: UTS_PREVIEW_TICKET_AUDIENCE,
            purpose: 'preview',
            resource,
          });
          if (eligibility.outcome !== 'eligible') return null;
          if (needsOutboundAuthority(target)) session.release();
          stage = 'authority';
          const { authority, sessionSso, personal } = await resolveTargetAuthority(target);
          stage = 'inspect_entry';
          const binding = { accountId: target.accountId, orgId: target.orgId };
          return target.orgId === null
            ? session.access(store =>
                store.drizzle(db =>
                  inspectPreviewEntry(
                    db,
                    ticketHash,
                    resource,
                    authority,
                    sessionSso,
                    personal,
                    binding
                  )
                )
              )
            : session.access(store =>
                store.transaction(tx =>
                  inspectPreviewEntry(
                    tx,
                    ticketHash,
                    resource,
                    authority,
                    sessionSso,
                    personal,
                    binding
                  )
                )
              );
        });
        return owner ? jsonResponse(owner, 200) : localCredentialRefused();
      }
      const { binding } = parsed.data;
      const resource = previewTicketResource(binding);
      stage = 'target_lookup';
      const session = createIdentityStoreSession(connectionString, deps.context);
      const issued = await session.scope(async () => {
        const target = await session.access(store =>
          store.drizzle(db => ticketAuthorityTarget(db, ticketHash))
        );
        if (target === null) return null;
        const eligibility = ticketEligibility(target, {
          audience: UTS_PREVIEW_TICKET_AUDIENCE,
          purpose: 'preview',
          resource,
        });
        if (eligibility.outcome !== 'eligible') return null;
        if (needsOutboundAuthority(target)) session.release();
        stage = 'crypto';
        const credential = UTS_PREVIEW_SESSION_PREFIX + randomCredential();
        const credentialHash = byteaParameter(await sha256(credential));
        stage = 'authority';
        const { authority, sessionSso, personal } = await resolveTargetAuthority(target);
        stage = 'issue_session';
        const expiresAt = await session.access(store =>
          store.transaction(tx =>
            issuePreviewSession(
              tx,
              deps.config.environment,
              ticketHash,
              credentialHash,
              binding,
              authority,
              sessionSso,
              personal
            )
          )
        );
        return expiresAt === null ? null : { credential, expiresAt };
      });
      if (issued === null) return localCredentialRefused();
      return jsonResponse(issued, 200);
    }
    const parsed = PreviewSessionVerifySchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);
    const { credential, host } = parsed.data;
    stage = 'crypto';
    const hash = byteaParameter(await sha256(credential));
    stage = 'target_lookup';
    const session = createIdentityStoreSession(connectionString, deps.context);
    const claims = await session.scope(async () => {
      const target = await session.access(store =>
        store.drizzle(db => previewSessionAuthorityTarget(db, hash))
      );
      if (target === null) return null;
      const binding = { accountId: target.accountId, orgId: target.orgId };
      if (needsOutboundAuthority(target)) session.release();
      stage = 'authority';
      const { authority, sessionSso, personal } = await resolveTargetAuthority(target);
      stage = 'verify_session';
      return target.orgId === null
        ? session.access(store =>
            store.drizzle(db =>
              verifyPreviewSession(db, hash, host, authority, binding, sessionSso, personal)
            )
          )
        : session.access(store =>
            store.transaction(tx =>
              verifyPreviewSession(tx, hash, host, authority, binding, sessionSso, personal)
            )
          );
    });
    if (!claims) return localCredentialRefused();
    const { parentSid, parentIssuedAt, ...response } = claims;
    return jsonResponse(
      response,
      200,
      parentIssuedAt === null
        ? {}
        : {
            [UTS_PREVIEW_PARENT_SID_HEADER]: parentSid,
            [UTS_PREVIEW_PARENT_ISSUED_AT_HEADER]: String(parentIssuedAt),
          }
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'uts.local_credentials.preview_session_failed',
        operation,
        stage,
        ...errorFields(error),
      })
    );
    return localCredentialUnavailable();
  }
}
