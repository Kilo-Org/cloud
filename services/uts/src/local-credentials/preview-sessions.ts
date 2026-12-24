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
  previewTicketResource,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { byteaParameter } from '../bff/session-queries';
import { withIdentityStore } from '../db/client';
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
  const resolveTargetAuthority = async (
    target: {
      accountId: string;
      orgId: string | null;
      connection: string | null;
      primaryEmail?: string | null;
      sessionId?: string | null;
    } | null
  ): Promise<{
    authority: OrgAuthorityAnswer | null;
    sessionSso: OrgAuthority | null | undefined;
    personal: PersonalGrantSso;
  }> => {
    if (target === null) {
      return {
        authority: null,
        sessionSso: undefined,
        personal: await resolvePersonalGrantSso(deps.ports, null, personalMode),
      };
    }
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
  try {
    if (issue) {
      const parsed = z
        .union([PreviewSessionInspectSchema, PreviewSessionIssueSchema])
        .safeParse(body);
      if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);
      const ticketHash = byteaParameter(await sha256(parsed.data.ticket));
      if ('target' in parsed.data) {
        const resource = previewTicketResource(parsed.data.target);
        const owner = await withIdentityStore(connectionString, deps.context, async store => {
          const target = await store.drizzle(db => ticketAuthorityTarget(db, ticketHash));
          const { authority, sessionSso, personal } = await resolveTargetAuthority(target);
          return store.transaction(tx =>
            inspectPreviewEntry(tx, ticketHash, resource, authority, sessionSso, personal)
          );
        });
        return owner ? jsonResponse(owner, 200) : localCredentialRefused();
      }
      const { binding } = parsed.data;
      const credential = UTS_PREVIEW_SESSION_PREFIX + randomCredential();
      const credentialHash = byteaParameter(await sha256(credential));
      const expiresAt = await withIdentityStore(connectionString, deps.context, async store => {
        const target = await store.drizzle(db => ticketAuthorityTarget(db, ticketHash));
        const { authority, sessionSso, personal } = await resolveTargetAuthority(target);
        return store.transaction(tx =>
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
        );
      });
      if (expiresAt === null) return localCredentialRefused();
      return jsonResponse({ credential, expiresAt }, 200);
    }
    const parsed = PreviewSessionVerifySchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);
    const { credential, host } = parsed.data;
    const hash = byteaParameter(await sha256(credential));
    const claims = await withIdentityStore(connectionString, deps.context, async store => {
      const target = await store.drizzle(db => previewSessionAuthorityTarget(db, hash));
      const binding = target === null ? null : { accountId: target.accountId, orgId: target.orgId };
      const { authority, sessionSso, personal } = await resolveTargetAuthority(target);
      return store.transaction(tx =>
        verifyPreviewSession(tx, hash, host, authority, binding, sessionSso, personal)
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
  } catch {
    return localCredentialUnavailable();
  }
}
