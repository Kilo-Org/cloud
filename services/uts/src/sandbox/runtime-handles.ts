import {
  RuntimeHandleClaimsSchema,
  RuntimeHandleIssueSchema,
  RuntimeHandleVerifySchema,
  UTS_RUNTIME_HANDLE_ISSUE_SCOPE,
  UTS_RUNTIME_HANDLE_PATH,
  UTS_RUNTIME_HANDLE_VERIFY_SCOPE,
  UTS_SANDBOX_WORKLOAD,
  type RuntimeHandleClaims,
} from '@kilocode/uts-contracts';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { decodeProtectedHeader } from 'jose';
import { z } from 'zod';
import { withIdentityStore } from '../db/client';
import type { UtsConfig } from '../env';
import { jsonResponse } from '../responses';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';

// The JWT-shaped projection preserves transport classification by audience; it is not a JWT
// signature. UTS backs the opaque final component and checks the full canonical projection.
const header = btoa(JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })).replace(/=+$/, '');
const utf8 = new TextEncoder();
function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function project(claims: RuntimeHandleClaims, secret: string): string {
  return `${header}.${encode(utf8.encode(JSON.stringify(claims)))}.${secret}`;
}
function secretOf(value: string): string | null {
  const [prefix, payload, secret, extra] = value.split('.');
  if (extra !== undefined || !prefix || !payload || !secret || !/^[\w-]{43}$/.test(secret)) return null;
  try {
    const { typ, alg } = decodeProtectedHeader(value);
    return typ === 'uts-runtime-handle' && alg === 'UTS-opaque' ? secret : null;
  } catch {
    return null;
  }
}
async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(value)));
}

const unavailable = () => jsonResponse({ error: 'temporarily_unavailable' }, 503);
const refused = () => jsonResponse({ error: 'access_denied' }, 403);

export async function handleRuntimeHandleRequest(
  request: Request,
  deps: {
    config: UtsConfig;
    context: ExecutionContext;
    callers: ServiceTokenVerifier;
    connectionString: string | null;
  }
): Promise<Response> {
  if (request.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  const issue = new URL(request.url).pathname === UTS_RUNTIME_HANDLE_PATH;
  const scope = issue ? UTS_RUNTIME_HANDLE_ISSUE_SCOPE : UTS_RUNTIME_HANDLE_VERIFY_SCOPE;
  const authentication = await deps.callers(request.headers.get('Authorization'), scope);
  if (authentication.status === 'unavailable') return unavailable();
  if (authentication.status !== 'verified' || authentication.workload !== UTS_SANDBOX_WORKLOAD) return refused();
  if (!deps.connectionString) return unavailable();
  if (!request.body) return jsonResponse({ error: 'invalid_request' }, 400);
  const bounded = await readBoundedStream(request.body, 8192);
  if (!bounded.ok) return jsonResponse({ error: 'invalid_request' }, 413);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bounded.bytes));
  } catch {
    return jsonResponse({ error: 'invalid_request' }, 400);
  }
  const connectionString = deps.connectionString;

  try {
    if (issue) {
      const input = RuntimeHandleIssueSchema.safeParse(body);
      if (!input.success) return jsonResponse({ error: 'invalid_request' }, 400);
      const previous = input.data.previous ? secretOf(input.data.previous) : null;
      const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
      const hash = await digest(secret);
      const previousHash = previous === null ? null : await digest(previous);
      const row = await withIdentityStore(connectionString, deps.context, store =>
        store.maybeOne(
          {
            text: 'SELECT * FROM uts.issue_runtime_handle($1, $2, $3, $4::jsonb)',
            values: [deps.config.environment, hash, previousHash, JSON.stringify(input.data.binding)],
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
    const hash = await digest(secret);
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
