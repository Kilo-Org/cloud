import {
  CI_BOT_ID_PREFIX,
  gatewayCiBotAccountId,
  gatewayCiBotMaxLifetimeSeconds,
  isGatewayCiBotAccountId,
  isGatewayCiBotWorkload,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ACCOUNT_AUDIENCE,
  UTS_CREDENTIAL_SCOPES,
  UtsAudienceSchema,
  UtsBotAccountSchema,
  UtsBotTokenLifetimeSchema,
  UtsScopeSchema,
  type UtsScopeEntry,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { Env } from '../env';
import { memoizePolicy } from '../policy-cache';
import type { ScopeRegistry } from '../scopes/policy';
import {
  BUNDLED_DEVELOPMENT_POLICIES_SELECTOR,
  BUNDLED_PRODUCTION_POLICIES_SELECTOR,
  DEVELOPMENT_BOT_TOKEN_POLICIES,
  PRODUCTION_BOT_TOKEN_POLICIES,
} from './production-policies';

/**
 * Bot-token policies (design 5.3, 6.5): which STS workload may mint tokens for which internal bot
 * account, in which organization, with which scopes and for how long. They are selected by the
 * Worker var `BOT_TOKEN_POLICIES` in `wrangler.jsonc` — either an inline JSON array or the exact
 * selector `"bundled:production"` (admitted only when `UTS_ENVIRONMENT === 'production'`) or
 * `"bundled:development"` (admitted only when `UTS_ENVIRONMENT === 'development'`), which
 * loads the reviewed list from `src/bot-token/production-policies.ts` to stay under Cloudflare's
 * 5,120-byte text-binding cap. An absent var or an empty array turns the mint off, and a var that
 * fails any rule below also keeps it off and logs the problems. Schema errors report the issue
 * path and code, parse and selector errors use fixed messages, and policy-rule problems identify
 * the failing rule and, for most policy rules, the workload and bot account identifiers (other
 * field values are not logged). The workloads the policies name are the mint's whole caller
 * allow-list.
 *
 * Load rules, each failing the whole var:
 * - at most one policy per workload and bot account;
 * - every scope is registered, accepts bot mint (or is an eligible grant scope), needs no
 *   session (a bot token has no `sid`), needs no step-up, is not privileged, changes no
 *   credential, belongs to no staff list and is not a UTS account API scope;
 * - Gateway CI bot rules: a workload that is a CI workload, or any account claiming a reserved
 *   `bot-ci-` id or a registered CI bot account, must be a CI workload with its exact registered
 *   account in the fixed Kilo payer organization, at most one policy per CI workload, the single
 *   `kilo-gateway:inference` scope, and a lifetime no greater than the workload's CI maximum.
 */

export const BotTokenPolicySchema = z.strictObject({
  /** The calling workload: the STS token's `client_id`, and the bot token's `client_id` and `req`. */
  workload: UtsAudienceSchema,
  /** The internal bot account every token of the policy names in `sub`. */
  account: UtsBotAccountSchema,
  /** The organization the bot acts in: the token's `org`, checked against its membership. */
  org: z.uuid(),
  scopes: z.array(UtsScopeSchema).min(1).max(8),
  lifetimeSeconds: UtsBotTokenLifetimeSchema,
});
export type BotTokenPolicy = z.infer<typeof BotTokenPolicySchema>;

const BotTokenPoliciesSchema = z.array(BotTokenPolicySchema).max(64);

/**
 * The problems of a whole policy list. Each message identifies the failing rule; most policy
 * rules prefix the workload and bot account identifiers, while the cross-policy uniqueness and
 * Gateway CI bot rule messages do not.
 */
function botTokenPolicyProblems(
  policies: readonly BotTokenPolicy[],
  scopes: ScopeRegistry
): string[] {
  const problems: string[] = [];
  const ciWorkloads = new Set<string>();
  for (const policy of policies) {
    const isCiWorkload = isGatewayCiBotWorkload(policy.workload);
    const claimsCiSubject =
      isGatewayCiBotAccountId(policy.account) || policy.account.startsWith(`${CI_BOT_ID_PREFIX}-`);
    if (isCiWorkload || claimsCiSubject) {
      if (
        !isCiWorkload ||
        ciWorkloads.has(policy.workload) ||
        policy.org.toLowerCase() !== KILO_CI_BOT_PAYER_ORGANIZATION_ID ||
        policy.account !== gatewayCiBotAccountId(policy.workload) ||
        policy.scopes.length !== 1 ||
        policy.scopes[0] !== KILO_GATEWAY_INFERENCE_SCOPE ||
        policy.lifetimeSeconds > gatewayCiBotMaxLifetimeSeconds(policy.workload)
      ) {
        problems.push('invalid Gateway CI bot policy');
      }
      ciWorkloads.add(policy.workload);
    }
    const at = `policy ${policy.workload} ${policy.account}`;
    if (new Set(policy.scopes).size !== policy.scopes.length) {
      problems.push(`${at}: scopes contains a duplicate`);
    }
    for (const scope of policy.scopes) {
      const entry = scopes(scope);
      if (entry === null) {
        problems.push(`${at}: a scope is not registered`);
      } else if (
        UTS_CREDENTIAL_SCOPES.includes(scope) ||
        (entry.issuance !== 'grant' && entry.issuance !== 'bot_mint') ||
        entry.requiresSession ||
        entry.stepUp ||
        entry.privileged ||
        entry.subjects.kind === 'staff' ||
        entry.audience === UTS_ACCOUNT_AUDIENCE
      ) {
        problems.push(`${at}: a scope is session-bound, privileged, staff-only or a UTS scope`);
      }
    }
  }
  const pairs = new Set(policies.map(policy => `${policy.workload}\u0000${policy.account}`));
  if (pairs.size !== policies.length) {
    problems.push('two policies share a workload and bot account');
  }
  return problems;
}

/**
 * The mint as the environment configures it: `off` without policies, `misconfigured` when the
 * var breaks a rule (the mint then stays off), `on` with the validated policies.
 */
export type BotTokenPolicies =
  | { status: 'off' }
  | { status: 'misconfigured'; problems: string[] }
  | { status: 'on'; policies: readonly BotTokenPolicy[] };

const cachedBotTokenPolicies = memoizePolicy<ScopeRegistry, BotTokenPolicies>();

const bundledBotTokenPolicies: Record<
  string,
  { environment: string; policies: readonly unknown[] }
> = {
  [BUNDLED_PRODUCTION_POLICIES_SELECTOR]: {
    environment: 'production',
    policies: PRODUCTION_BOT_TOKEN_POLICIES,
  },
  [BUNDLED_DEVELOPMENT_POLICIES_SELECTOR]: {
    environment: 'development',
    policies: DEVELOPMENT_BOT_TOKEN_POLICIES,
  },
};

/**
 * Validates `BOT_TOKEN_POLICIES` against the scope registry `scopes`, once per registry, raw var
 * and environment (src/policy-cache.ts).
 */
export function botTokenPolicies(
  env: Pick<Env, 'BOT_TOKEN_POLICIES'> & { UTS_ENVIRONMENT?: string },
  scopes: ScopeRegistry
): BotTokenPolicies {
  const cacheKey = `${env.BOT_TOKEN_POLICIES ?? ''}\u0000${env.UTS_ENVIRONMENT ?? ''}`;
  return cachedBotTokenPolicies(scopes, cacheKey, () => loadBotTokenPolicies(env, scopes));
}

function loadBotTokenPolicies(
  env: Pick<Env, 'BOT_TOKEN_POLICIES'> & { UTS_ENVIRONMENT?: string },
  scopes: ScopeRegistry
): BotTokenPolicies {
  const raw = env.BOT_TOKEN_POLICIES;
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '') return { status: 'off' };
  let json: unknown;
  const bundled = Object.hasOwn(bundledBotTokenPolicies, trimmed)
    ? bundledBotTokenPolicies[trimmed]
    : undefined;
  if (bundled) {
    const { environment, policies } = bundled;
    if (env.UTS_ENVIRONMENT !== environment) {
      return {
        status: 'misconfigured',
        problems: [`${trimmed} BOT_TOKEN_POLICIES requires UTS_ENVIRONMENT=${environment}`],
      };
    }
    json = policies;
  } else {
    try {
      json = JSON.parse(trimmed);
    } catch {
      return { status: 'misconfigured', problems: ['BOT_TOKEN_POLICIES is not JSON'] };
    }
  }
  const parsed = BotTokenPoliciesSchema.safeParse(json);
  if (!parsed.success) {
    return {
      status: 'misconfigured',
      problems: parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.code}`),
    };
  }
  if (parsed.data.length === 0) return { status: 'off' };
  const problems = botTokenPolicyProblems(parsed.data, scopes);
  return problems.length === 0
    ? { status: 'on', policies: parsed.data }
    : { status: 'misconfigured', problems };
}

/**
 * How long a token of `policy` for a scope with `entry` lives. A PAT-eligible scope may live the
 * policy's lifetime, since a PAT carries it far longer; any other scope keeps its registered
 * maximum (10 minutes or less).
 */
export function botTokenLifetimeSeconds(policy: BotTokenPolicy, entry: UtsScopeEntry): number {
  return entry.patEligible
    ? policy.lifetimeSeconds
    : Math.min(policy.lifetimeSeconds, entry.maxLifetimeSeconds);
}
