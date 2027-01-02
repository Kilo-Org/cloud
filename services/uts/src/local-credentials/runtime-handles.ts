import {
  RuntimeHandleIssueSchema,
  RuntimeHandleVerifySchema,
  UTS_RUNTIME_HANDLE_ALG,
  UTS_RUNTIME_HANDLE_ISSUE_SCOPE,
  UTS_RUNTIME_HANDLE_PATH,
  UTS_RUNTIME_HANDLE_TYP,
  UTS_RUNTIME_HANDLE_VERIFY_SCOPE,
  type RuntimeHandleClaims,
} from '@kilocode/uts-contracts';
import { base64url } from 'jose';
import { errorFields } from '../audit/maintenance';
import { byteaParameter } from '../bff/session-queries';
import { createIdentityStoreSession } from '../db/client';
import { jsonResponse } from '../responses';
import { sandboxSessionBinding } from '../sso-authority/prefetch';
import { resolveOrgAuthorityOrNull, type OrgAuthorityAnswer } from '../sso-authority/ports';
import { isRandomCredential, randomCredential, sha256 } from '../token/credentials';
import {
  localCredentialRefused as refused,
  localCredentialUnavailable as unavailable,
  readLocalCredentialRequest,
  type LocalCredentialDeps,
} from './request';
import {
  issueRuntimeHandle,
  readRuntimeHandleForVerify,
  recheckRuntimeHandle,
  runtimeHandleAuthorityAllowed,
  runtimeHandleClaims,
} from './runtime-handle-store';

// The JWT-shaped projection preserves transport classification by audience; it is not a JWT
// signature. UTS backs the opaque final component and checks the full canonical projection.
const header = base64url.encode(
  JSON.stringify({ typ: UTS_RUNTIME_HANDLE_TYP, alg: UTS_RUNTIME_HANDLE_ALG })
);
function project(claims: RuntimeHandleClaims, secret: string): string {
  return `${header}.${base64url.encode(JSON.stringify(claims))}.${secret}`;
}
function secretOf(value: string): string | null {
  const [prefix, payload, secret, extra] = value.split('.');
  return extra === undefined && prefix === header && payload && secret && isRandomCredential(secret)
    ? secret
    : null;
}

type RuntimeHandleStage =
  | 'crypto'
  | 'binding_lookup'
  | 'org_authority'
  | 'issue_handle'
  | 'verify_handle';

export async function handleRuntimeHandleRequest(
  request: Request,
  deps: LocalCredentialDeps
): Promise<Response> {
  const issue = new URL(request.url).pathname === UTS_RUNTIME_HANDLE_PATH;
  const scope = issue ? UTS_RUNTIME_HANDLE_ISSUE_SCOPE : UTS_RUNTIME_HANDLE_VERIFY_SCOPE;
  const read = await readLocalCredentialRequest(request, scope, deps);
  if (read instanceof Response) return read;
  const { body, connectionString } = read;
  let stage: RuntimeHandleStage = 'crypto';

  try {
    if (issue) {
      const input = RuntimeHandleIssueSchema.safeParse(body);
      if (!input.success) return jsonResponse({ error: 'invalid_request' }, 400);
      stage = 'crypto';
      const previous = input.data.previous ? secretOf(input.data.previous) : null;
      const secret = randomCredential();
      const hash = await sha256(secret);
      const previousHash = previous === null ? null : await sha256(previous);
      const { binding } = input.data;
      stage = 'binding_lookup';
      const session = createIdentityStoreSession(connectionString, deps.context);
      const row = await session.scope(async () => {
        const grant = await session.access(store =>
          store.drizzle(db => sandboxSessionBinding(db, binding.sandboxSessionKey ?? ''))
        );
        if (grant === null) return null;
        let authority: OrgAuthorityAnswer | null = null;
        if (grant.orgId !== null) {
          session.release();
          stage = 'org_authority';
          authority = await resolveOrgAuthorityOrNull(deps.ports, grant.accountId, grant.orgId);
        }
        stage = 'issue_handle';
        return await session.access(store =>
          store.transaction(tx =>
            issueRuntimeHandle(
              tx,
              deps.config.environment,
              byteaParameter(hash),
              previousHash && byteaParameter(previousHash),
              binding,
              authority
            )
          )
        );
      });
      if (row === null) return refused();
      stage = 'crypto';
      const issued = row.reused ? previous : secret;
      if (issued === null) return unavailable();
      return jsonResponse({ credential: project(row.claims, issued) }, 200);
    }
    const input = RuntimeHandleVerifySchema.safeParse(body);
    if (!input.success) return jsonResponse({ error: 'invalid_request' }, 400);
    stage = 'crypto';
    const secret = secretOf(input.data.credential);
    if (secret === null) return refused();
    const hash = await sha256(secret);
    stage = 'verify_handle';
    const expiryOnly = input.data.expiryOnly === true;
    const hashParam = byteaParameter(hash);
    const session = createIdentityStoreSession(connectionString, deps.context);
    const claims = await session.scope(async () => {
      const row = await session.access(store =>
        store.drizzle(db => readRuntimeHandleForVerify(db, hashParam, expiryOnly))
      );
      if (row === null) return null;
      if (expiryOnly || row.orgId === null)
        return runtimeHandleClaims(row.binding, row.accountId, row.orgId);
      session.release();
      stage = 'org_authority';
      const authority = await resolveOrgAuthorityOrNull(deps.ports, row.accountId, row.orgId);
      if (!runtimeHandleAuthorityAllowed(authority)) return null;
      stage = 'verify_handle';
      return await session.access(store =>
        store.drizzle(db => recheckRuntimeHandle(db, hashParam, row, authority))
      );
    });
    stage = 'crypto';
    if (!claims || project(claims, secret) !== input.data.credential) return refused();
    return jsonResponse(claims, 200);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'uts.local_credentials.runtime_handle_failed',
        operation: issue ? 'issue' : 'verify',
        stage,
        ...errorFields(error),
      })
    );
    return unavailable();
  }
}
