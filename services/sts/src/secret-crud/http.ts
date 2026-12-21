import {
  ACCESS_TOKEN_ALGORITHMS,
  ACCESS_TOKEN_TYPE,
  SECRET_CRUD_PATHS,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_INCLUDE_REJECTED_BY_HEADER,
  ServiceTokenClaimsSchema,
  UTS_STAFF_AUTHORIZATION_HEADER,
  secretCrudResultHttpStatus,
  serviceSubject,
  type SecretCrudPath,
  type SecretCrudResult,
} from '@kilocode/sts-contracts';
import { plainRpcResult } from '@kilocode/uts-contracts';
import { createLocalJWKSet, jwtVerify } from 'jose';
import type { WaitUntil } from '../broker';
import { mintDoCapability } from '../dos/capability-auth';
import {
  bundleObjectName,
  getBundleStub,
  getRefresherStub,
  getSecretCrudStub,
  secretCrudObjectName,
} from '../dos/stubs';
import type { Env, StsConfig } from '../env';
import { InfisicalClient } from '../infisical/client';
import { signManagerAssertion } from '../infisical/sign-manager-assertion';
import type { PolicyIndex } from '../policy/load';
import type { TokenJwk } from '../tokens/key-ring';
import type { BodyReadResult } from '../types';
import { secretCrudAttemptedAction, secretCrudTargetEnvironment, serveSecretCrud } from './serve';
import { verifyUtsStaffToken } from './staff-token';

/**
 * The secret-CRUD HTTP boundary (Step 14). Two credentials, both verified here in STS:
 * `Authorization` carries the scoped `web` STS service token (audience `sts`, scope
 * `sts:secret-crud`, subject `service:web`), verified against STS's own token key set;
 * `X-Uts-Staff-Authorization` carries the staff member's UTS token, verified in
 * `staff-token.ts`. Either failure is `identity_rejected` before the body is trusted.
 * Answers are `Cache-Control: no-store`; no secret value is ever logged.
 */

type CrudPrincipal = 'crud' | 'dev-crud';

const crudClients: Record<CrudPrincipal, { identityId: string; client: InfisicalClient } | null> = {
  crud: null,
  'dev-crud': null,
};

function crudClientFor(
  env: Env,
  config: StsConfig,
  principal: CrudPrincipal
): InfisicalClient | null {
  const manager = principal === 'crud' ? config.crud : config.devCrud;
  if (manager === null) return null;
  const cached = crudClients[principal];
  if (cached !== null && cached.identityId === manager.identityId) return cached.client;
  // A Worker-scope client serves unrelated requests: never share one caller's login.
  const client = new InfisicalClient(manager, () => signManagerAssertion(env, config, principal), {
    sharePendingLogin: false,
  });
  crudClients[principal] = { identityId: manager.identityId, client };
  return client;
}

type ParsedBearer =
  | { status: 'ok'; token: string }
  | { status: 'absent' }
  | { status: 'malformed' };

function bearer(request: Request, header: string): ParsedBearer {
  const value = request.headers.get(header);
  if (value === null) return { status: 'absent' };
  // RFC 9110 §11.1: authentication schemes are case-insensitive. A header using another
  // scheme is unsupported authentication information, not a malformed Bearer credential.
  const trimmed = value.trim();
  if (!/^Bearer(?:\s|$)/i.test(trimmed)) return { status: 'absent' };
  // RFC 6750 §2.1: one or more spaces (1*SP) follow the scheme, then a non-empty token
  // with no whitespace.
  const match = /^Bearer +(\S+)$/i.exec(trimmed);
  return match === null ? { status: 'malformed' } : { status: 'ok', token: match[1] };
}

async function verifyWorkloadToken(
  token: string,
  config: StsConfig,
  tokenJwks: readonly TokenJwk[]
): Promise<boolean> {
  try {
    const jwks = createLocalJWKSet({ keys: [...tokenJwks] });
    const { payload } = await jwtVerify(token, jwks, {
      issuer: config.issuer,
      audience: STS_SECRET_CRUD.audience,
      algorithms: [...ACCESS_TOKEN_ALGORITHMS],
      clockTolerance: 60,
      typ: ACCESS_TOKEN_TYPE,
    });
    const claims = ServiceTokenClaimsSchema.safeParse(payload);
    return (
      claims.success &&
      claims.data.scope === STS_SECRET_CRUD.scope &&
      claims.data.sub === serviceSubject('web') &&
      claims.data.env === config.environment
    );
  } catch {
    return false;
  }
}

function json(
  result: SecretCrudResult,
  statusOverride?: number,
  challenge: 'authentication_required' | 'invalid_token' = 'authentication_required'
): Response {
  const status = statusOverride ?? secretCrudResultHttpStatus(result);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  };
  // RFC 6750 §3 requires at least one auth-param on a Bearer challenge. §3.1 forbids an
  // error code when the request lacks authentication information or uses another scheme,
  // and uses error="invalid_token" when a presented Bearer token is malformed or rejected.
  if (status === 401) {
    headers['www-authenticate'] =
      challenge === 'invalid_token' ? 'Bearer error="invalid_token"' : 'Bearer realm="sts"';
  }
  if (result.status === 'unavailable') headers['retry-after'] = String(result.retryAfterSeconds);
  if (result.status === 'not_configured') headers['retry-after'] = '30';
  return new Response(JSON.stringify(result), { status, headers });
}

export function isSecretCrudPath(pathname: string): pathname is SecretCrudPath {
  return (SECRET_CRUD_PATHS as readonly string[]).includes(pathname);
}

export async function handleSecretCrudRequest(params: {
  request: Request;
  env: Env;
  config: StsConfig;
  policies: PolicyIndex;
  /** Loads STS's token key set; called only once both credential headers are present. */
  loadTokenJwks: () => Promise<readonly TokenJwk[] | null>;
  /** Reads the capped request body; called only after both credentials verify. */
  readBody: () => Promise<BodyReadResult>;
  waitUntil: WaitUntil;
}): Promise<Response> {
  const { request, env, config } = params;
  const pathname = new URL(request.url).pathname as SecretCrudPath;

  // No body buffering and no key-set RPC before this gate and the credential checks below:
  // an unauthenticated caller costs this route nothing but header reads.
  if (
    config.crud === null ||
    (secretCrudTargetEnvironment(pathname) === 'dev' && config.devCrud === null)
  ) {
    return json({ status: 'not_configured' });
  }

  const workloadToken = bearer(request, 'authorization');
  const staffToken = bearer(request, UTS_STAFF_AUTHORIZATION_HEADER);
  if (workloadToken.status !== 'ok' || staffToken.status !== 'ok') {
    const challenge =
      workloadToken.status === 'malformed' || staffToken.status === 'malformed'
        ? 'invalid_token'
        : 'authentication_required';
    return json({ status: 'identity_rejected' }, undefined, challenge);
  }
  const tokenJwks = await params.loadTokenJwks();
  if (tokenJwks === null) return json({ status: 'unavailable', retryAfterSeconds: 30 });
  if (!(await verifyWorkloadToken(workloadToken.token, config, tokenJwks))) {
    return json({ status: 'identity_rejected' }, undefined, 'invalid_token');
  }
  // `staff-token.ts` reads the presented scope without its signature only to pick the
  // verifier route; the verifier re-checks it from the signed claims, and the route gate in
  // `serve.ts` enforces the exact scope each path accepts.
  const staffResult = await verifyUtsStaffToken(staffToken.token, env, config, params.waitUntil);
  if (!staffResult.ok) {
    if (staffResult.kind === 'unavailable') {
      return json({ status: 'unavailable', retryAfterSeconds: 30 });
    }
    return json({ status: 'identity_rejected' }, undefined, 'invalid_token');
  }

  // Both credentials verified above: only now is the body read. An oversized, stalled or
  // unparsable body is an authenticated refusal, audited with the staff subject and path
  // alone — the unparsed body itself never enters the record.
  const auditInvalidRequest = async () =>
    await getSecretCrudStub(env, config).recordAudit(
      {
        action: 'denied',
        actorSub: staffResult.staff.sub,
        outcome: 'denied',
        attemptedAction: secretCrudAttemptedAction(pathname),
        targetEnvironment: secretCrudTargetEnvironment(pathname),
        refusalReason: 'invalid_request',
      },
      true,
      await mintDoCapability(env, 'SecretCrudDO', 'recordAudit', secretCrudObjectName(config))
    );
  const read = await params.readBody();
  if (read.status !== 'ok') {
    await auditInvalidRequest();
    return json({ status: 'invalid_request' }, read.status === 'timed_out' ? 408 : 413);
  }
  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    await auditInvalidRequest();
    return json({ status: 'invalid_request' });
  }

  const result = await serveSecretCrud(pathname, body, staffResult.staff, {
    crud: config.crud,
    client: crudClientFor(env, config, 'crud'),
    devClient: crudClientFor(env, config, 'dev-crud'),
    ledger: getSecretCrudStub(env, config),
    ledgerCapability: async method =>
      await mintDoCapability(env, 'SecretCrudDO', method, secretCrudObjectName(config)),
    freshLedger: () => getSecretCrudStub(env, config),
    deliveryTail: async (workload, key, sinceMs, ownFolderOnly) => {
      try {
        return await plainRpcResult(
          getBundleStub(env, config, workload).secretCrudDeliveryTail(
            key,
            sinceMs,
            ownFolderOnly,
            await mintDoCapability(
              env,
              'BundleDO',
              'secretCrudDeliveryTail',
              bundleObjectName(config.environment, workload)
            )
          )
        );
      } catch {
        return null;
      }
    },
    knownWorkloads: async () => {
      try {
        return await plainRpcResult(
          getRefresherStub(env, config).knownWorkloads(
            await mintDoCapability(env, 'RefresherDO', 'knownWorkloads', config.environment)
          )
        );
      } catch {
        return null;
      }
    },
    policies: params.policies.forEnvironment('production'),
    superAdmins: config.secretCrudSuperAdmins,
    staff: config.secretCrudStaff,
    axiomToken: config.axiomQueryToken,
    axiomEdgeUrl: config.axiomEdgeUrl,
    axiomAuditDataset: config.axiomAuditDataset,
    axiomRelayScript: config.axiomRelayScript,
    includeRejectedBy: request.headers.get(STS_SECRET_CRUD_INCLUDE_REJECTED_BY_HEADER) === '1',
    stsEnvironment: config.environment,
  });
  return json(result);
}
