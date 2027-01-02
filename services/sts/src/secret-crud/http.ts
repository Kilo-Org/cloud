import {
  ACCESS_TOKEN_ALGORITHMS,
  ACCESS_TOKEN_TYPE,
  SECRET_CRUD_LEDGER_DEADLINE_MS,
  SECRET_CRUD_PATHS,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_INCLUDE_REJECTED_BY_HEADER,
  ServiceTokenClaimsSchema,
  TOKEN_CLOCK_SKEW_SECONDS,
  UTS_STAFF_AUTHORIZATION_HEADER,
  secretCrudResultHttpStatus,
  serviceSubject,
  type SecretCrudPath,
  type SecretCrudResult,
} from '@kilocode/sts-contracts';
import { plainRpcResult } from '@kilocode/uts-contracts';
import { extractStrictBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { createLocalJWKSet, jwtVerify } from 'jose';
import type { WaitUntil } from '../broker';
import { mintDoCapability } from '../dos/capability-auth';
import { errorName } from '../dos/common';
import {
  bundleObjectName,
  getBundleStub,
  getRefresherStub,
  getSecretCrudStub,
  secretCrudObjectName,
} from '../dos/stubs';
import {
  managerConfigFor,
  type CrudManagerPrincipal,
  type Env,
  type ManagerConfig,
  type StsConfig,
} from '../env';
import { InfisicalClient } from '../infisical/client';
import { signManagerAssertion } from '../infisical/sign-manager-assertion';
import type { PolicyIndex } from '../policy/load';
import { callWithDeadline } from '../rpc';
import type { TokenJwk } from '../tokens/key-ring';
import type { BodyReadResult } from '../types';
import { stsBearerChallenge, stsStepUpChallenge } from '../metadata';
import {
  secretCrudAttemptedAction,
  secretCrudRequiredScope,
  secretCrudTargetEnvironment,
  serveSecretCrud,
} from './serve';
import { verifyUtsStaffToken } from './staff-token';

/**
 * The secret-CRUD HTTP boundary (Step 14). Two credentials, both verified here in STS:
 * `Authorization` carries the scoped `web` STS service token (audience `sts`, scope
 * `sts:secret-crud`, subject `service:web`), verified against STS's own token key set;
 * `X-Uts-Staff-Authorization` carries the staff member's UTS token, verified in
 * `staff-token.ts`. Either failure is `identity_rejected` before the body is trusted.
 * Answers are `Cache-Control: no-store`; no secret value is ever logged.
 */

type CrudClientEntry = {
  manager: ManagerConfig;
  signerContext: {
    environment: StsConfig['environment'];
    jurisdiction: StsConfig['jurisdiction'];
    stsEnvironment: Env['STS_ENVIRONMENT'];
    stsIssuer: Env['STS_ISSUER'];
    doCapabilityKey: Env['STS_DO_CAPABILITY_KEY'];
    doCapabilityKeyPrevious: Env['STS_DO_CAPABILITY_KEY_PREVIOUS'];
  };
  client: InfisicalClient;
};

const crudClients: Record<CrudManagerPrincipal, CrudClientEntry | null> = {
  crud: null,
  'dev-crud': null,
};

function sameManagerConfig(left: ManagerConfig, right: ManagerConfig): boolean {
  return (
    left.baseUrl === right.baseUrl &&
    left.projectId === right.projectId &&
    left.environmentSlug === right.environmentSlug &&
    left.identityId === right.identityId &&
    left.login.issuer === right.login.issuer &&
    left.login.subject === right.login.subject &&
    left.login.audience === right.login.audience
  );
}

function sameSignerContext(
  left: CrudClientEntry['signerContext'],
  right: CrudClientEntry['signerContext']
): boolean {
  return (
    left.environment === right.environment &&
    left.jurisdiction === right.jurisdiction &&
    left.stsEnvironment === right.stsEnvironment &&
    left.stsIssuer === right.stsIssuer &&
    left.doCapabilityKey === right.doCapabilityKey &&
    left.doCapabilityKeyPrevious === right.doCapabilityKeyPrevious
  );
}

function crudClientFor(
  env: Env,
  config: StsConfig,
  principal: CrudManagerPrincipal
): InfisicalClient | null {
  const configured = managerConfigFor(config, principal);
  if (configured === null) return null;
  const manager: ManagerConfig = { ...configured, login: { ...configured.login } };
  const signerContext: CrudClientEntry['signerContext'] = {
    environment: config.environment,
    jurisdiction: config.jurisdiction,
    stsEnvironment: env.STS_ENVIRONMENT,
    stsIssuer: env.STS_ISSUER,
    doCapabilityKey: env.STS_DO_CAPABILITY_KEY,
    doCapabilityKeyPrevious: env.STS_DO_CAPABILITY_KEY_PREVIOUS,
  };
  const cached = crudClients[principal];
  if (
    cached !== null &&
    sameManagerConfig(cached.manager, manager) &&
    sameSignerContext(cached.signerContext, signerContext)
  ) {
    return cached.client;
  }
  const signerEnv = Object.assign(Object.create(env) as Env, {
    STS_ENVIRONMENT: signerContext.stsEnvironment,
    STS_ISSUER: signerContext.stsIssuer,
    STS_DO_CAPABILITY_KEY: signerContext.doCapabilityKey,
    STS_DO_CAPABILITY_KEY_PREVIOUS: signerContext.doCapabilityKeyPrevious,
  });
  const signerConfig = Object.assign(Object.create(config) as StsConfig, {
    environment: signerContext.environment,
    jurisdiction: signerContext.jurisdiction,
  });
  // A Worker-scope client serves unrelated requests: never share one caller's login.
  const client = new InfisicalClient(
    manager,
    () => signManagerAssertion(signerEnv, signerConfig, principal),
    { sharePendingLogin: false }
  );
  crudClients[principal] = { manager, signerContext, client };
  return client;
}

async function verifyWorkloadToken(
  token: string,
  config: StsConfig,
  tokenJwks: readonly TokenJwk[]
): Promise<'verified' | 'insufficient_scope' | 'rejected'> {
  try {
    const jwks = createLocalJWKSet({ keys: [...tokenJwks] });
    const { payload } = await jwtVerify(token, jwks, {
      issuer: config.issuer,
      audience: STS_SECRET_CRUD.audience,
      algorithms: [...ACCESS_TOKEN_ALGORITHMS],
      clockTolerance: TOKEN_CLOCK_SKEW_SECONDS,
      typ: ACCESS_TOKEN_TYPE,
    });
    const claims = ServiceTokenClaimsSchema.safeParse(payload);
    if (
      !claims.success ||
      // Bearer-only route: refuse any sender-constrained (`cnf`) token rather than accepting it
      // without a DPoP proof (RFC 9449 §7.1).
      claims.data.cnf !== undefined ||
      claims.data.sub !== serviceSubject('web') ||
      claims.data.env !== config.environment
    ) {
      return 'rejected';
    }
    if (claims.data.scope !== STS_SECRET_CRUD.scope) return 'insufficient_scope';
    return 'verified';
  } catch {
    return 'rejected';
  }
}

function json(
  config: StsConfig,
  result: SecretCrudResult,
  options?: { statusOverride?: number; challenge?: string; requiredScope?: string }
): Response {
  const status = options?.statusOverride ?? secretCrudResultHttpStatus(result);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  };
  if (result.status === 'refused' && result.reason === 'step_up_stale') {
    headers['www-authenticate'] = stsStepUpChallenge(config);
  } else if (result.status === 'refused' && result.reason === 'scope_mismatch') {
    headers['www-authenticate'] = stsBearerChallenge(
      config,
      'insufficient_scope',
      options?.requiredScope
    );
  } else if (status === 401) {
    headers['www-authenticate'] = options?.challenge ?? stsBearerChallenge(config);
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

  // The configuration gate and header parsing reject missing configuration and missing or
  // malformed Authorization / X-Uts-Staff-Authorization credentials before any body read.
  // Presenting both headers as non-empty Bearer tokens does load the token key set below,
  // before verifyWorkloadToken checks the workload credential's signature.
  if (
    config.crud === null ||
    (secretCrudTargetEnvironment(pathname) === 'dev' && config.devCrud === null)
  ) {
    return json(config, { status: 'not_configured' });
  }

  const workloadToken = extractStrictBearerToken(request.headers.get('authorization'));
  const staffToken = extractStrictBearerToken(request.headers.get(UTS_STAFF_AUTHORIZATION_HEADER));
  if (workloadToken === null || staffToken === null) {
    return json(config, { status: 'identity_rejected' });
  }
  const tokenJwks = await params.loadTokenJwks();
  if (tokenJwks === null) return json(config, { status: 'unavailable', retryAfterSeconds: 30 });
  const workloadStatus = await verifyWorkloadToken(workloadToken, config, tokenJwks);
  if (workloadStatus === 'insufficient_scope') {
    return json(
      config,
      { status: 'refused', reason: 'scope_mismatch' },
      { requiredScope: STS_SECRET_CRUD.scope }
    );
  }
  if (workloadStatus === 'rejected') {
    return json(
      config,
      { status: 'identity_rejected' },
      { challenge: stsBearerChallenge(config, 'invalid_token') }
    );
  }
  // `staff-token.ts` reads the presented scope without its signature only to pick the
  // verifier route; the verifier re-checks it from the signed claims, and the route gate in
  // `serve.ts` enforces the exact scope each path accepts.
  const staffResult = await verifyUtsStaffToken(staffToken, env, config, params.waitUntil);
  if (!staffResult.ok) {
    return json(
      config,
      staffResult.kind === 'unavailable'
        ? { status: 'unavailable', retryAfterSeconds: 30 }
        : { status: 'identity_rejected' },
      staffResult.kind === 'unavailable'
        ? undefined
        : { challenge: stsBearerChallenge(config, 'invalid_token') }
    );
  }

  // Both credentials verified above: only now is the body read. An oversized, stalled or
  // unparsable body is an authenticated refusal, audited with the staff subject and path
  // alone — the unparsed body itself never enters the record.
  const auditInvalidRequest = async (): Promise<boolean> => {
    const outcome = await callWithDeadline(
      async () =>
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
        ),
      SECRET_CRUD_LEDGER_DEADLINE_MS
    );
    if (outcome.status !== 'answered') return false;
    const value = outcome.value;
    return !(typeof value === 'object' && value !== null && 'reason' in value);
  };
  const unavailableAudit = () => json(config, { status: 'unavailable', retryAfterSeconds: 30 });
  const read = await params.readBody();
  if (read.status !== 'ok') {
    if (!(await auditInvalidRequest())) return unavailableAudit();
    return json(
      config,
      { status: 'invalid_request' },
      { statusOverride: read.status === 'timed_out' ? 408 : 413 }
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    if (!(await auditInvalidRequest())) return unavailableAudit();
    return json(config, { status: 'invalid_request' });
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
      } catch (error) {
        console.warn('sts: secret-crud delete gate dependency failed', {
          dependency: 'bundle_do',
          stage: 'delivery_tail',
          outcome: 'rpc_failed',
          workload,
          reason: errorName(error),
          stsEnvironment: config.environment,
        });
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
      } catch (error) {
        console.warn('sts: secret-crud delete gate dependency failed', {
          dependency: 'refresher_do',
          stage: 'known_workloads',
          outcome: 'rpc_failed',
          reason: errorName(error),
          stsEnvironment: config.environment,
        });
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
  return json(config, result, { requiredScope: secretCrudRequiredScope(pathname) });
}
