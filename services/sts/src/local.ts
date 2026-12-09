import { timingSafeEqual } from 'node:crypto';
import {
  BundleRequestSchema,
  JWKS_PATH,
  LOCAL_STS_ISSUER,
  STS_BUNDLE_HTTP_PATH,
  STS_SCOPE_REGISTRY,
  STS_TOKEN_HTTP_PATH,
  scopeAudience,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import workloads from '../../../dev/local/auth/workloads.json';
import { SecretsBroker as Broker, serveWorkerCall, serveWorkerMint } from './broker';
import { BundleDO as BrokerBundle } from './dos/BundleDO';
import { RefresherDO as BrokerRefresher } from './dos/RefresherDO';
import { MANAGER_JWKS_PATH, readConfig, type Env } from './env';
import { bundleResponse, handleRequest, mintResponse, readCappedText } from './http';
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

const scopes = {
  ...STS_SCOPE_REGISTRY,
  'fake-llm': {
    scopes: workloads['dev-stack'].scopes.filter(scope => scopeAudience(scope) === 'fake-llm'),
  },
  'cloud-agent-e2e': {
    scopes: workloads['dev-stack'].scopes.filter(
      scope => scopeAudience(scope) === 'cloud-agent-e2e'
    ),
  },
};

const policies = loadPolicies(
  Object.fromEntries(
    Object.entries(workloads).map(([workload, { secrets, scopes }]) => [
      `${workload}.yaml`,
      JSON.stringify({
        workload,
        environments: ['staging'],
        identity: { kind: 'worker-binding' },
        secrets,
        audiences: [...new Set(scopes.map(scopeAudience))],
        scopes,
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
const identitiesSchema = z.strictObject({
  web: z.string().length(43),
  'ai-gateway': z.string().length(43),
  'dev-stack': z.string().length(43),
  'cloud-agent-next': z.string().length(43),
});

function localCaller(request: Request, env: LocalEnv): string | null {
  const credentials = identitiesSchema.parse(JSON.parse(env.LOCAL_STS_IDENTITIES));
  // The scheme is case-insensitive (RFC 9110); the caller name and key stay case-sensitive.
  const match = /^bearer\s+(web|ai-gateway|dev-stack|cloud-agent-next)\.([A-Za-z0-9_-]{43})$/i.exec(
    request.headers.get('authorization') ?? ''
  );
  if (!match) return null;
  for (const [caller, key] of Object.entries(credentials)) {
    if (match[1] === caller && timingSafeEqual(Buffer.from(match[2]), Buffer.from(key)))
      return caller;
  }
  return null;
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
