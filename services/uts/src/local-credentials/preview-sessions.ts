import {
  PreviewSessionInspectSchema,
  PreviewSessionIssueSchema,
  PreviewSessionVerifySchema,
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
        const owner = await withIdentityStore(connectionString, deps.context, store =>
          store.transaction(tx => inspectPreviewEntry(tx, ticketHash, resource))
        );
        return owner ? jsonResponse(owner, 200) : localCredentialRefused();
      }
      const { binding } = parsed.data;
      const credential = UTS_PREVIEW_SESSION_PREFIX + randomCredential();
      const credentialHash = byteaParameter(await sha256(credential));
      const expiresAt = await withIdentityStore(connectionString, deps.context, store =>
        store.transaction(tx =>
          issuePreviewSession(tx, deps.config.environment, ticketHash, credentialHash, binding)
        )
      );
      if (expiresAt === null) return localCredentialRefused();
      return jsonResponse({ credential, expiresAt }, 200);
    }
    const parsed = PreviewSessionVerifySchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);
    const { credential, host } = parsed.data;
    const hash = byteaParameter(await sha256(credential));
    const claims = await withIdentityStore(connectionString, deps.context, store =>
      store.transaction(tx => verifyPreviewSession(tx, hash, host))
    );
    return claims ? jsonResponse(claims, 200) : localCredentialRefused();
  } catch {
    return localCredentialUnavailable();
  }
}
