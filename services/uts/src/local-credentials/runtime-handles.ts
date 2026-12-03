import {
  RuntimeHandleClaimsSchema,
  RuntimeHandleIssueSchema,
  RuntimeHandleVerifySchema,
  UTS_RUNTIME_HANDLE_ISSUE_SCOPE,
  UTS_RUNTIME_HANDLE_PATH,
  UTS_RUNTIME_HANDLE_VERIFY_SCOPE,
  type RuntimeHandleClaims,
} from '@kilocode/uts-contracts';
import { base64url } from 'jose';
import { z } from 'zod';
import { withIdentityStore } from '../db/client';
import { jsonResponse } from '../responses';
import { isRandomCredential, randomCredential, sha256 } from '../token/credentials';
import {
  localCredentialRefused as refused,
  localCredentialUnavailable as unavailable,
  readLocalCredentialRequest,
  type LocalCredentialDeps,
} from './request';

// The JWT-shaped projection preserves transport classification by audience; it is not a JWT
// signature. UTS backs the opaque final component and checks the full canonical projection.
const header = base64url.encode(JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' }));
function project(claims: RuntimeHandleClaims, secret: string): string {
  return `${header}.${base64url.encode(JSON.stringify(claims))}.${secret}`;
}
function secretOf(value: string): string | null {
  const [prefix, payload, secret, extra] = value.split('.');
  return extra === undefined && prefix === header && payload && secret && isRandomCredential(secret)
    ? secret
    : null;
}

export async function handleRuntimeHandleRequest(
  request: Request,
  deps: LocalCredentialDeps
): Promise<Response> {
  const issue = new URL(request.url).pathname === UTS_RUNTIME_HANDLE_PATH;
  const scope = issue ? UTS_RUNTIME_HANDLE_ISSUE_SCOPE : UTS_RUNTIME_HANDLE_VERIFY_SCOPE;
  const read = await readLocalCredentialRequest(request, scope, deps);
  if (read instanceof Response) return read;
  const { body, connectionString } = read;

  try {
    if (issue) {
      const input = RuntimeHandleIssueSchema.safeParse(body);
      if (!input.success) return jsonResponse({ error: 'invalid_request' }, 400);
      const previous = input.data.previous ? secretOf(input.data.previous) : null;
      const secret = randomCredential();
      const hash = await sha256(secret);
      const previousHash = previous === null ? null : await sha256(previous);
      const row = await withIdentityStore(connectionString, deps.context, store =>
        store.maybeOne(
          {
            text: 'SELECT * FROM uts.issue_runtime_handle($1, $2, $3, $4::jsonb)',
            values: [
              deps.config.environment,
              hash,
              previousHash,
              JSON.stringify(input.data.binding),
            ],
          },
          z.object({ claims: RuntimeHandleClaimsSchema, reused: z.boolean() })
        )
      );
      if (row === null) return refused();
      const issued = row.reused ? previous : secret;
      if (issued === null) return unavailable();
      return jsonResponse({ credential: project(row.claims, issued) }, 200);
    }
    const input = RuntimeHandleVerifySchema.safeParse(body);
    if (!input.success) return jsonResponse({ error: 'invalid_request' }, 400);
    const secret = secretOf(input.data.credential);
    if (secret === null) return refused();
    const hash = await sha256(secret);
    const row = await withIdentityStore(connectionString, deps.context, store =>
      store.maybeOne(
        {
          text: 'SELECT uts.verify_runtime_handle($1, $2) AS claims',
          values: [hash, input.data.expiryOnly === true],
        },
        z.object({ claims: RuntimeHandleClaimsSchema.nullable() })
      )
    );
    if (!row?.claims || project(row.claims, secret) !== input.data.credential) return refused();
    return jsonResponse(row.claims, 200);
  } catch {
    return unavailable();
  }
}
