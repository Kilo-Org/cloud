import { STS_SCOPE_REGISTRY } from '@kilocode/sts-contracts';
import { loadPolicies } from '../../src/policy/load';
import type { MintAuthority } from '../../src/tokens/mint';

/**
 * The Worker-binding policies the test Worker serves. The test Worker runs as `development`, and
 * every shipped Worker policy serves production only, so the Worker tests read these fixed
 * development policies instead: their grants stay put when a shipped policy changes.
 */
export const servedPolicies = loadPolicies({
  'audit-relay.yaml': `
workload: audit-relay
environments: [development]
identity:
  kind: worker-binding
secrets: [AUDIT_RELAY_AXIOM_TOKEN, INFISICAL_EU_AUDIT_READ_TOKEN]
environmentGrants:
  development:
    secrets: [AUDIT_RELAY_SLACK_WEBHOOK_PAGE]
`,
  'o11y.yaml': `
workload: o11y
environments: [development]
identity:
  kind: worker-binding
secrets: [O11Y_SLACK_WEBHOOK_PAGE, O11Y_SLACK_WEBHOOK_TICKET, O11Y_CF_CONTAINERS_API_TOKEN]
environmentGrants:
  development:
    secrets: [O11Y_CF_AE_API_TOKEN]
`,
  'usage-ingest.yaml': `
workload: usage-ingest
environments: [development]
identity:
  kind: worker-binding
secrets: []
scopes: ['web:sts.canary', 'web:usage.record']
`,
});

/** The mint authority of the test Worker's `SecretsBroker`: the served policies, shipped scopes. */
export const servedMintAuthority: MintAuthority = {
  policies: servedPolicies,
  scopes: STS_SCOPE_REGISTRY,
};
