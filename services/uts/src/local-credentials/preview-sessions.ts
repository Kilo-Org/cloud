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
import { jsonResponse } from '../responses';
import {
  previewSessionBinding,
  previewSessionConnection,
  ticketBinding,
  ticketSessionConnection,
} from '../sso-authority/prefetch';
import {
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type OrgAuthority,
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
          const binding = await store.drizzle(db => ticketBinding(db, ticketHash));
          const authority =
            binding === null
              ? null
              : await resolveOrgAuthorityOrNull(deps.ports, binding.accountId, binding.orgId);
          const target = await store.drizzle(db => ticketSessionConnection(db, ticketHash));
          const sessionSso: OrgAuthority | null | undefined =
            target === null
              ? undefined
              : target.connection === null
                ? null
                : await ssoAuthorityForConnection(deps.ports.sso, target.connection);
          return store.transaction(tx =>
            inspectPreviewEntry(tx, ticketHash, resource, authority, sessionSso)
          );
        });
        return owner ? jsonResponse(owner, 200) : localCredentialRefused();
      }
      const { binding } = parsed.data;
      const credential = UTS_PREVIEW_SESSION_PREFIX + randomCredential();
      const credentialHash = byteaParameter(await sha256(credential));
      const expiresAt = await withIdentityStore(connectionString, deps.context, async store => {
        const ticket = await store.drizzle(db => ticketBinding(db, ticketHash));
        const authority =
          ticket === null
            ? null
            : await resolveOrgAuthorityOrNull(deps.ports, ticket.accountId, ticket.orgId);
        const target = await store.drizzle(db => ticketSessionConnection(db, ticketHash));
        const sessionSso: OrgAuthority | null | undefined =
          target === null
            ? undefined
            : target.connection === null
              ? null
              : await ssoAuthorityForConnection(deps.ports.sso, target.connection);
        return store.transaction(tx =>
          issuePreviewSession(
            tx,
            deps.config.environment,
            ticketHash,
            credentialHash,
            binding,
            authority,
            sessionSso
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
      const binding = await store.drizzle(db => previewSessionBinding(db, hash));
      const authority =
        binding === null
          ? null
          : await resolveOrgAuthorityOrNull(deps.ports, binding.accountId, binding.orgId);
      const target = await store.drizzle(db => previewSessionConnection(db, hash));
      const sessionSso: OrgAuthority | null | undefined =
        target === null
          ? undefined
          : target.connection === null
            ? null
            : await ssoAuthorityForConnection(deps.ports.sso, target.connection);
      return store.transaction(tx =>
        verifyPreviewSession(tx, hash, host, authority, binding, sessionSso)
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
