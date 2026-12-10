import { timingSafeEqual } from 'node:crypto';
import {
  BundleRequestSchema,
  JWKS_PATH,
  LOCAL_STS_ISSUER,
  STS_BUNDLE_HTTP_PATH,
  STS_SCOPE_REGISTRY,
  STS_TOKEN_HTTP_PATH,
  WorkloadNameSchema,
  scopeAudience,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import overrides from '../../../dev/local/auth/workloads.json';
import { SecretsBroker as Broker, serveWorkerCall, serveWorkerMint } from './broker';
import { BundleDO as BrokerBundle } from './dos/BundleDO';
import { RefresherDO as BrokerRefresher } from './dos/RefresherDO';
import { MANAGER_JWKS_PATH, readConfig, type Env } from './env';
import { bundleResponse, handleRequest, mintResponse, readCappedText } from './http';
import { policyIndex } from './policy';
import { localGrants, mergeLocalGrants, type LocalGrants } from './policy/local';
import { loadPolicies } from './policy/load';

export {
  DbMigrationLeaseDO,
  DenialDO,
  DeployTokenDO,
  GithubAppTokenDO,
  SecretCrudDO,
  SignerDO,
  TokenKeySetDO,
  TokenSignerDO,
} from './index';

/** The local-only drivers and secret overrides; every other workload's grants come from policy. */
const localOnly = z
  .record(
    z.string(),
    z.strictObject({
      secrets: z.array(z.string()).default([]),
      scopes: z.array(z.string()).default([]),
    })
  )
  .parse(overrides);

const devStackScopes = localOnly['dev-stack']?.scopes ?? [];
const scopes = {
  ...STS_SCOPE_REGISTRY,
  'fake-llm': {
    scopes: devStackScopes.filter(scope => scopeAudience(scope) === 'fake-llm'),
  },
  'cloud-agent-e2e': {
    scopes: devStackScopes.filter(scope => scopeAudience(scope) === 'cloud-agent-e2e'),
  },
};

const workloads = new Map<string, LocalGrants>();
for (const policy of policyIndex.all()) workloads.set(policy.workload, localGrants(policy));
for (const [workload, extra] of Object.entries(localOnly)) {
  const current = workloads.get(workload) ?? { secrets: [], scopes: [] };
  workloads.set(workload, mergeLocalGrants(current, extra));
}

const policies = loadPolicies(
  Object.fromEntries(
    [...workloads].map(([workload, { secrets, scopes: workloadScopes }]) => [
      `${workload}.yaml`,
      JSON.stringify({
        workload,
        environments: ['staging'],
        identity: { kind: 'worker-binding' },
        secrets,
        scopes: workloadScopes,
      }),
    ])
  ),
  { scopeRegistry: scopes }
);
const authority = { policies, scopes };

export class SecretsBroker extends Broker {
  static override readonly mintAuthority = authority;
}
export class BundleDO extends BrokerBundle {
  static override readonly policies = policies;
}
export class RefresherDO extends BrokerRefresher {
  static override readonly policies = policies;
}

type LocalEnv = Env & { LOCAL_STS_IDENTITIES: string };
const identitiesSchema = z.record(WorkloadNameSchema, z.string().length(43));

function localCaller(request: Request, env: LocalEnv): string | null {
  const credentials = identitiesSchema.parse(JSON.parse(env.LOCAL_STS_IDENTITIES));
  // The scheme is case-insensitive (RFC 9110); the caller name and key stay case-sensitive.
  const match = /^bearer\s+([a-z0-9-]+)\.([A-Za-z0-9_-]{43})$/i.exec(
    request.headers.get('authorization') ?? ''
  );
  if (!match || !Object.hasOwn(credentials, match[1])) return null;
  const key = credentials[match[1]];
  if (key === undefined) return null;
  const expected = Buffer.from(key, 'utf8');
  const presented = Buffer.from(match[2], 'utf8');
  if (expected.length !== presented.length) return null;
  return timingSafeEqual(expected, presented) ? match[1] : null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== LOCAL_STS_ISSUER || env.STS_ISSUER !== LOCAL_STS_ISSUER) {
      return new Response(null, { status: 403 });
    }
    if (request.method === 'GET' && [MANAGER_JWKS_PATH, JWKS_PATH].includes(url.pathname)) {
      return await handleRequest(request, env, ctx, authority);
    }
    if (
      request.method !== 'POST' ||
      ![STS_TOKEN_HTTP_PATH, STS_BUNDLE_HTTP_PATH].includes(url.pathname)
    ) {
      return new Response(null, { status: 404 });
    }
    const caller = localCaller(request, env);
    if (caller === null) {
      // The same refusal the hosted broker answers, so a client sees one 401 shape from either.
      return url.pathname === STS_TOKEN_HTTP_PATH
        ? mintResponse({ status: 'identity_rejected' })
        : bundleResponse({ status: 'denied', reason: 'identity_rejected' });
    }
    const config = readConfig(env);
    const raw = await readCappedText(request, 8192);
    if (raw.status === 'timed_out') return new Response(null, { status: 408 });
    if (raw.status === 'too_large') return new Response(null, { status: 413 });
    let body: unknown;
    try {
      body = raw.text === '' ? {} : JSON.parse(raw.text);
    } catch {
      return new Response(null, { status: 400 });
    }
    const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise);
    if (url.pathname === STS_TOKEN_HTTP_PATH) {
      return mintResponse(await serveWorkerMint(env, config, caller, body, waitUntil, authority));
    }
    const parsed = BundleRequestSchema.safeParse(body);
    if (!parsed.success) return new Response(null, { status: 400 });
    return bundleResponse(
      await serveWorkerCall(env, config, caller, parsed.data, waitUntil, 'http', policies)
    );
  },
} satisfies ExportedHandler<LocalEnv>;
