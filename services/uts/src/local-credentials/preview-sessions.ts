import {
  PreviewSessionClaimsSchema,
  PreviewSessionIssueSchema,
  PreviewSessionVerifySchema,
  UTS_PREVIEW_SESSION_ISSUE_SCOPE,
  UTS_PREVIEW_SESSION_PATH,
  UTS_PREVIEW_SESSION_PREFIX,
  UTS_PREVIEW_SESSION_VERIFY_SCOPE,
  previewTicketResource,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { withIdentityStore } from '../db/client';
import { jsonResponse } from '../responses';
import { randomCredential, sha256 } from '../token/credentials';
import {
  localCredentialRefused,
  localCredentialUnavailable,
  readLocalCredentialRequest,
  type LocalCredentialDeps,
} from './request';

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
      const parsed = PreviewSessionIssueSchema.safeParse(body);
      if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);
      const { ticket, binding } = parsed.data;
      const credential = UTS_PREVIEW_SESSION_PREFIX + randomCredential();
      const [ticketHash, credentialHash] = await Promise.all([sha256(ticket), sha256(credential)]);
      const row = await withIdentityStore(connectionString, deps.context, store =>
        store.maybeOne(
          {
            text: 'SELECT uts.issue_preview_session($1, $2, $3, $4, $5::jsonb) AS expires',
            values: [
              deps.config.environment,
              ticketHash,
              credentialHash,
              previewTicketResource(binding),
              JSON.stringify(binding),
            ],
          },
          z.object({ expires: z.number().int().positive().nullable() })
        )
      );
      if (!row?.expires) return localCredentialRefused();
      return jsonResponse({ credential, expiresAt: row.expires }, 200);
    }
    const parsed = PreviewSessionVerifySchema.safeParse(body);
    if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);
    const { credential, host } = parsed.data;
    const hash = await sha256(credential);
    const row = await withIdentityStore(connectionString, deps.context, store =>
      store.maybeOne(
        { text: 'SELECT uts.verify_preview_session($1, $2) AS claims', values: [hash, host] },
        z.object({ claims: PreviewSessionClaimsSchema.nullable() })
      )
    );
    return row?.claims ? jsonResponse(row.claims, 200) : localCredentialRefused();
  } catch {
    return localCredentialUnavailable();
  }
}
