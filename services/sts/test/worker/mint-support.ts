import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import {
  AuditEventSchema,
  STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
  STS_AUTO_ROUTING_ADMIN_READ,
  STS_AUTO_ROUTING_ADMIN_WRITE,
  STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ,
  STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE,
  STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE,
  STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL,
  STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
  STS_AUTO_ROUTING_CLASSIFY,
  STS_AUTO_ROUTING_DECIDE,
  STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS,
  STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START,
  STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ,
  STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ,
  STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP,
  STS_CLOUD_AGENT_NEXT_SESSION_PREPARE,
  STS_CLOUD_AGENT_NEXT_SESSION_UPDATE,
  STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE,
  STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ,
  STS_CODE_REVIEW_CANCEL,
  STS_CODE_REVIEW_DISPATCH,
  STS_CODE_REVIEW_RETRY_FRESH,
  STS_CODE_REVIEW_STATUS_READ,
  type STS_ENVIRONMENTS,
  STS_KILO_CHAT_MESSAGES_POST_AS_USER,
  STS_MODEL_EVAL_INGEST_INTERNAL_CALL,
  STS_NOTIFICATIONS_INTERNAL_CALL,
  STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH,
  STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
  STS_SECURITY_SYNC_DISMISS_FINDING,
  STS_SECURITY_SYNC_MANUAL_SYNC,
  STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE,
  STS_SESSION_SYNC_INTERNAL_CALL,
  STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
  STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL,
  STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE,
  STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ,
  STS_WEB_BOT_SESSION_CALLBACK,
  STS_WEB_BYOC_CREDENTIALS_READ,
  STS_WEB_BYOC_CREDENTIALS_WRITE,
  STS_WEB_CODE_REVIEW_AGENT_CALLBACK,
  STS_WEB_CODE_REVIEW_STATUS_CALLBACK,
  STS_WEB_COMPUTE_BALANCE_ALERT,
  STS_WEB_GLANCEABLE_SNAPSHOT_READ,
  STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH,
  STS_WEB_SCIM_SYNC,
  STS_WEB_SECURITY_ANALYSIS_CALLBACK,
  STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH,
  STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE,
  STS_WEB_USAGE_RECEIPTS_READ,
  STS_WEB_USAGE_RECORD_BENCHMARK_GRADER,
  STS_WEB_USAGE_RECORD_CLASSIFIER,
  STS_WEB_USAGE_RECORD_REGION_HANDOFF,
  STS_WEB_USER_DATA_EXPORT_READY,
  type AuditEvent,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { afterAll, afterEach, beforeEach, vi } from 'vitest';
import { clearDenialBuffers } from '../../src/audit/denials';
import { serveWorkerMint } from '../../src/broker';
import { TOKEN_SIGNER_SHARDS } from '../../src/constants';
import { getDenialStub, getTokenSignerStub } from '../../src/dos/stubs';
import { TokenSignerDO } from '../../src/dos/TokenSignerDO';
import { loadPolicies } from '../../src/policy/load';
import {
  defaultMintAuthority,
  resetMintRateBuckets,
  serveMint,
  type MintAuthority,
} from '../../src/tokens/mint';
import { stubOfflineNetwork } from './manager';
import { resetDenialObject, resetTokenSignerObject } from './reset';
import { config, env } from './test-env';

export const audiences = Array.from({ length: 9 }, (_, index) => `aud-${index + 1}`);
export const scopes = Object.fromEntries(
  audiences.map(audience => [audience, { scopes: [`${audience}:read`] }])
);

/** Nine registered audiences; `probe` may mint for the first eight, `fly-minter` for `aud-1`. */
export const authority: MintAuthority = {
  scopes,
  policies: loadPolicies(
    {
      'probe.yaml': `
workload: probe
environments: [development]
identity:
  kind: worker-binding
secrets: []
scopes: [${audiences
        .slice(0, 8)
        .map(audience => `'${audience}:read'`)
        .join(', ')}]
`,
      'fly-minter.yaml': `
workload: fly-minter
environments: [development]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: fly-minter
  appId: '2222'
secrets: []
scopes: ['aud-1:read']
`,
      'fly-prod.yaml': `
workload: fly-prod
environments: [production]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: fly-prod
  appId: '3333'
secrets: []
scopes: ['aud-1:read']
`,
      'vercel-web.yaml': `
workload: vercel-web
environments: [production]
identity:
  kind: vercel-oidc
  teamSlug: acme
  teamId: team_Acme1
  projectId: prj_Web1
  projectName: acme-web
  environments: [production]
secrets: []
environmentGrants:
  production:
    scopes: ['aud-2:read']
`,
    },
    { scopeRegistry: scopes }
  ),
};

export function entries(count: number): MintRequest['tokens'] {
  return audiences.slice(0, count).map(audience => ({ audience, scope: `${audience}:read` }));
}

export let pending: Promise<unknown>[] = [];
export const waitUntil = (promise: Promise<unknown>) => {
  pending.push(promise);
};

let resetOptions: { resetSigners: boolean; resetDenials: boolean } = {
  resetSigners: true,
  resetDenials: true,
};

export function configureMintReset(options: {
  resetSigners?: boolean;
  resetDenials?: boolean;
}): void {
  resetOptions = {
    resetSigners: options.resetSigners ?? true,
    resetDenials: options.resetDenials ?? true,
  };
}

export async function drainPending(): Promise<void> {
  while (pending.length > 0) {
    await Promise.all(pending.splice(0));
  }
}

/**
 * Deploys `authority` to the token signers too: each signer re-checks a mint against its own
 * policies and registry, so a test authority must reach them as a deploy would.
 */
export function signUnder(active: MintAuthority): void {
  TokenSignerDO.policyIndexOverride = active.policies;
  TokenSignerDO.scopeRegistryOverride = active.scopes;
}

export function mint(caller: string, request: unknown): Promise<MintResult> {
  signUnder(authority);
  return serveWorkerMint(env, config, caller, request, waitUntil, authority);
}

beforeEach(async () => {
  pending = [];
  clearDenialBuffers();
  resetMintRateBuckets();
  stubOfflineNetwork();
  const resets: Promise<unknown>[] = [];
  if (resetOptions.resetSigners) {
    resets.push(
      ...SHARDS.map(shard => resetTokenSignerObject(getTokenSignerStub(env, config, shard)))
    );
  }
  if (resetOptions.resetDenials) {
    resets.push(resetDenialObject(getDenialStub(env, config)));
  }
  await Promise.all(resets);
});

afterEach(async () => {
  await drainPending();
  stubOfflineNetwork();
  vi.restoreAllMocks();
  TokenSignerDO.policyIndexOverride = null;
  TokenSignerDO.scopeRegistryOverride = null;
});

afterAll(() => {
  configureMintReset({ resetSigners: true, resetDenials: true });
});

export const SHARDS = Array.from({ length: TOKEN_SIGNER_SHARDS }, (_, shard) => shard);

/** The issued rows of every signer shard. */
async function issuedRows(): Promise<Array<{ data: { attributes: Record<string, unknown> } }>> {
  const rows: Array<{ type: string; data: { attributes: Record<string, unknown> } }> = [];
  for (const shard of SHARDS) {
    const events = await runInDurableObject(
      getTokenSignerStub(env, config, shard),
      (_instance, state) =>
        state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray()
          .map(
            row =>
              JSON.parse(row.event) as {
                type: string;
                data: { attributes: Record<string, unknown> };
              }
          )
    );
    rows.push(...events);
  }
  return rows.filter(event => event.type === 'ai.kilo.sts.token.issued');
}

/** Writes the open denial windows as audit events and returns them. */
export async function flushedDenials(): Promise<AuditEvent[]> {
  await drainPending();
  const stub = getDenialStub(env, config);
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(`UPDATE denial_window SET minute = '2020-01-01T00:00'`);
  });
  await runDurableObjectAlarm(stub);
  return await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(row => AuditEventSchema.parse(JSON.parse(row.event) as unknown))
  );
}

/** Mints `entry` for `workload` under the shipped policies and registry, with no identity check. */
export async function mintAsShipped(
  environment: (typeof STS_ENVIRONMENTS)[number],
  workload: string,
  entry: { audience: string; scope: string },
  options?: { drainPending?: boolean }
) {
  signUnder(defaultMintAuthority);
  const result = await serveMint(
    env,
    { ...config, environment },
    {
      caller: { channel: 'http', workload, identity: 'test', attestationExp: null, claims: {} },
      request: { tokens: [entry] },
      waitUntil,
      authority: defaultMintAuthority,
    }
  );
  if (options?.drainPending ?? true) {
    await drainPending();
  }
  return result;
}

/** The reason the shipped policies refuse `workload` a scope its policy does not grant. */
export function refusalReason(
  environment: (typeof STS_ENVIRONMENTS)[number],
  workload: string,
  audience: string
): 'unknown_workload' | 'audience_not_allowed' | 'scope_not_allowed' {
  const policy = defaultMintAuthority.policies.get(environment, workload);
  if (policy === null) return 'unknown_workload';
  return policy.audiences.includes(audience) ? 'scope_not_allowed' : 'audience_not_allowed';
}

/**
 * Each phase 2 C1 scope and its sender, the workload its docblock in scopes.ts names.
 * Scopes with multiple senders have one row per sender.
 */
const SENDERS = [
  [STS_WEB_COMPUTE_BALANCE_ALERT, 'container-usage-meter'],
  [STS_WEB_SCIM_SYNC, 'cloudflare-scim-sync'],
  [STS_WEB_USER_DATA_EXPORT_READY, 'user-data-export'],
  [STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH, 'cloudflare-security-sync'],
  [STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE, 'security-auto-analysis'],
  [STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE, 'auto-routing-benchmark'],
  [STS_WEB_USAGE_RECEIPTS_READ, 'auto-routing-benchmark'],
  [STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ, 'auto-routing-benchmark'],
  [STS_WEB_USAGE_RECORD_BENCHMARK_GRADER, 'auto-routing-benchmark'],
  [STS_WEB_USAGE_RECORD_CLASSIFIER, 'auto-routing'],
  [STS_WEB_USAGE_RECORD_REGION_HANDOFF, 'ai-gateway'],
  [STS_WEB_GLANCEABLE_SNAPSHOT_READ, 'notifications'],
  [STS_WEB_BYOC_CREDENTIALS_READ, 'cloud-agent-next'],
  [STS_WEB_BYOC_CREDENTIALS_WRITE, 'cloud-agent-next'],
  [STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH, 'cloud-agent-next'],
  [STS_WEB_BOT_SESSION_CALLBACK, 'cloud-agent-next'],
  [STS_WEB_SECURITY_ANALYSIS_CALLBACK, 'cloud-agent-next'],
  [STS_WEB_CODE_REVIEW_AGENT_CALLBACK, 'cloud-agent-next'],
  [{ audience: 'web', scope: 'web:cloud-agent-automation.authorize' }, 'cloud-agent-next'],
  [STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK, 'cloud-agent-next'],
  [STS_WEB_CODE_REVIEW_STATUS_CALLBACK, 'kilo-code-review-worker'],
  [STS_CLOUD_AGENT_NEXT_SESSION_PREPARE, 'web'],
  [STS_CLOUD_AGENT_NEXT_SESSION_PREPARE, 'kilo-code-review-worker'],
  [STS_CLOUD_AGENT_NEXT_SESSION_PREPARE, 'security-auto-analysis'],
  [STS_CLOUD_AGENT_NEXT_SESSION_PREPARE, 'cloudflare-webhook-agent-ingest'],
  [STS_CLOUD_AGENT_NEXT_SESSION_UPDATE, 'kilo-code-review-worker'],
  [STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP, 'web'],
  [STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS, 'web'],
  [STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS, 'kilo-code-review-worker'],
  [STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS, 'cloudflare-webhook-agent-ingest'],
  [STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ, 'web'],
  [STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ, 'web'],
  [STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ, 'web'],
  [STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ, 'web'],
  [STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START, 'web'],
  [STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP, 'web'],
  [STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE, 'web'],
  [STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ, 'web'],
  [STS_CODE_REVIEW_DISPATCH, 'web'],
  [STS_CODE_REVIEW_STATUS_READ, 'web'],
  [STS_CODE_REVIEW_CANCEL, 'web'],
  [STS_CODE_REVIEW_RETRY_FRESH, 'web'],
  [STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE, 'web'],
  [STS_SECURITY_SYNC_MANUAL_SYNC, 'web'],
  [STS_SECURITY_SYNC_DISMISS_FINDING, 'web'],
  [STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL, 'web'],
  [STS_MODEL_EVAL_INGEST_INTERNAL_CALL, 'web'],
  [STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL, 'web'],
  [STS_SESSION_SYNC_INTERNAL_CALL, 'web'],
  [STS_NOTIFICATIONS_INTERNAL_CALL, 'web'],
  [STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH, 'ai-gateway'],
  [STS_KILO_CHAT_MESSAGES_POST_AS_USER, 'web'],
  [STS_KILO_CHAT_MESSAGES_POST_AS_USER, 'cloudflare-webhook-agent-ingest'],
  [STS_AUTO_ROUTING_ADMIN_READ, 'web'],
  [STS_AUTO_ROUTING_ADMIN_WRITE, 'web'],
  [STS_AUTO_ROUTING_DECIDE, 'ai-gateway'],
  [STS_AUTO_ROUTING_CLASSIFY, 'ai-gateway'],
  [STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ, 'web'],
  [STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE, 'web'],
  [STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ, 'web'],
  [STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ, 'ai-gateway'],
  [STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ, 'auto-routing'],
  [STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE, 'ai-gateway'],
  [STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL, 'auto-routing'],
  [STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ, 'auto-routing'],
] as const;

export { SENDERS, issuedRows };
