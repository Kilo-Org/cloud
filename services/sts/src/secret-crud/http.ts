import {
  SECRET_CRUD_PATHS,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
  ServiceTokenClaimsSchema,
  UTS_STAFF_AUTHORIZATION_HEADER,
  secretCrudResultHttpStatus,
  serviceSubject,
  type SecretCrudPath,
  type SecretCrudResult,
} from '@kilocode/sts-contracts';
import { inspectBearerScope, type WaitUntil } from '@kilocode/verify';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { getBundleStub, getRefresherStub, getSecretCrudStub } from '../dos/stubs';
import type { Env, StsConfig } from '../env';
import { InfisicalClient } from '../infisical/client';
import { signManagerAssertion } from '../infisical/sign-manager-assertion';
import type { PolicyIndex } from '../policy/load';
import type { TokenJwk } from '../tokens/key-ring';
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

let crudClient: { identityId: string; client: InfisicalClient } | null = null;

function clientFor(env: Env, config: StsConfig): InfisicalClient | null {
  if (config.crud === null) return null;
  if (crudClient === null || crudClient.identityId !== config.crud.identityId) {
    crudClient = {
      identityId: config.crud.identityId,
      // A Worker-scope client serves unrelated requests: never share one caller's login.
      client: new InfisicalClient(
        config.crud,
        () => signManagerAssertion(env, config, 'crud'),
        { sharePendingLogin: false }
      ),
    };
  }
  return crudClient.client;
}

function bearer(request: Request, header: string): string | null {
  const value = request.headers.get(header);
  if (value === null || !value.startsWith('Bearer ')) return null;
  const token = value.slice('Bearer '.length).trim();
  return token.length === 0 ? null : token;
}

async function verifyWorkloadToken(
  token: string,
  config: StsConfig,
  tokenJwks: readonly TokenJwk[]
): Promise<boolean> {
  try {
    const jwks = createLocalJWKSet({ keys: [...tokenJwks] as never[] });
    const { payload } = await jwtVerify(token, jwks, {
      issuer: config.issuer,
      audience: STS_SECRET_CRUD.audience,
      algorithms: ['EdDSA'],
      clockTolerance: 60,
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

function json(result: SecretCrudResult): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  };
  if (result.status === 'unavailable') headers['retry-after'] = String(result.retryAfterSeconds);
  if (result.status === 'not_configured') headers['retry-after'] = '30';
  return new Response(JSON.stringify(result), {
    status: secretCrudResultHttpStatus(result),
    headers,
  });
}

export function isSecretCrudPath(pathname: string): pathname is SecretCrudPath {
  return (SECRET_CRUD_PATHS as readonly string[]).includes(pathname);
}

export async function handleSecretCrudRequest(params: {
  request: Request;
  env: Env;
  config: StsConfig;
  policies: PolicyIndex;
  tokenJwks: readonly TokenJwk[] | null;
  bodyText: string | null;
  waitUntil: WaitUntil;
}): Promise<Response> {
  const { request, env, config } = params;
  const pathname = new URL(request.url).pathname as SecretCrudPath;

  if (config.crud === null) return json({ status: 'not_configured' });

  const workloadToken = bearer(request, 'authorization');
  const staffToken = bearer(request, UTS_STAFF_AUTHORIZATION_HEADER);
  if (workloadToken === null || staffToken === null || params.tokenJwks === null) {
    return json(
      params.tokenJwks === null && workloadToken !== null
        ? { status: 'unavailable', retryAfterSeconds: 30 }
        : { status: 'identity_rejected' }
    );
  }
  if (!(await verifyWorkloadToken(workloadToken, config, params.tokenJwks))) {
    return json({ status: 'identity_rejected' });
  }
  // The scope is read without its signature only to pick the verifier route; the verifier
  // re-checks it from the signed claims, and the route gate in `serve.ts` enforces the exact
  // scope each path accepts.
  const presented = inspectBearerScope(`Bearer ${staffToken}`)?.scopeHint;
  if (presented !== STS_SECRET_CRUD.scope && presented !== STS_SECRET_CRUD_APPROVE.scope) {
    return json({ status: 'identity_rejected' });
  }
  const staffResult = await verifyUtsStaffToken(
    staffToken,
    env,
    config,
    presented,
    params.waitUntil
  );
  if (!staffResult.ok) {
    return json(
      staffResult.kind === 'unavailable'
        ? { status: 'unavailable', retryAfterSeconds: 30 }
        : { status: 'identity_rejected' }
    );
  }

  // Both credentials verified above: an oversized or unparsable body is an
  // authenticated refusal, audited with the staff subject and path alone — the
  // unparsed body itself never enters the record.
  const auditInvalidRequest = () =>
    getSecretCrudStub(env, config).recordAudit({
      action: 'denied',
      actorSub: staffResult.staff.sub,
      outcome: 'denied',
      attemptedAction: secretCrudAttemptedAction(pathname),
      targetEnvironment: secretCrudTargetEnvironment(pathname),
      refusalReason: 'invalid_request',
    });
  if (params.bodyText === null) {
    await auditInvalidRequest();
    return json({ status: 'invalid_request' });
  }
  let body: unknown;
  try {
    body = JSON.parse(params.bodyText);
  } catch {
    await auditInvalidRequest();
    return json({ status: 'invalid_request' });
  }

  const result = await serveSecretCrud(pathname, body, staffResult.staff, {
    crud: config.crud,
    client: clientFor(env, config),
    ledger: getSecretCrudStub(env, config),
    deliveryTail: async (workload, key, sinceMs) => {
      try {
        return await getBundleStub(env, config, workload).secretCrudDeliveryTail(key, sinceMs);
      } catch {
        return null;
      }
    },
    knownWorkloads: async () => {
      try {
        return await getRefresherStub(env, config).knownWorkloads();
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
    stsEnvironment: config.environment,
  });
  return json(result);
}
