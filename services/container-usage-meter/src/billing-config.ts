import {
  workerSecretsFor,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { containerUsageMeterBrokerProof, type ContainerUsageMeterSecretsEnv } from './secrets';

export const MINIMUM_REMAINING_MICRODOLLARS = 5_000_000;
const DEFAULT_WARN_REMAINING_MICRODOLLARS = 10_000_000;
const CLOUD_AGENT_SERVICE = 'cloud-agent-next';
const CLOUD_AGENT_SERVICE_PREFIX = `${CLOUD_AGENT_SERVICE}-`;
const SERVICE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WILDCARD_PATTERN = /[*?]/;
const WHITESPACE_PATTERN = /\s/;
let configurationLogged = false;

export type BillingConfig = {
  services: ReadonlySet<string>;
  userIds: ReadonlySet<string>;
  orgIds: ReadonlySet<string>;
  cloudAgentUserIds: ReadonlySet<string>;
  cloudAgentOrgIds: ReadonlySet<string>;
  cloudAgentExemptOrgIds: ReadonlySet<string>;
  cloudAgentShadowUserIds: ReadonlySet<string>;
  cloudAgentShadowOrgIds: ReadonlySet<string>;
  cloudAgentConfigValid: boolean;
  warnRemainingMicrodollars: number;
  enabled: boolean;
};

export const SHADOW_ONLY_BILLING_CONFIG: BillingConfig = {
  services: new Set(),
  userIds: new Set(),
  orgIds: new Set(),
  cloudAgentUserIds: new Set(),
  cloudAgentOrgIds: new Set(),
  cloudAgentExemptOrgIds: new Set(),
  cloudAgentShadowUserIds: new Set(),
  cloudAgentShadowOrgIds: new Set(),
  cloudAgentConfigValid: false,
  warnRemainingMicrodollars: DEFAULT_WARN_REMAINING_MICRODOLLARS,
  enabled: false,
};

type BillingEnvironment = {
  WORKER_ENV?: string;
  CONTAINER_BILLING_SERVICES?: string;
  CONTAINER_BILLING_USER_IDS?: string;
  CONTAINER_BILLING_ORG_IDS?: string;
  CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS?: string;
  CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS?: string;
  CONTAINER_BILLING_CLOUD_AGENT_SHADOW_USER_IDS?: string;
  CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS?: string;
  CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS?: string;
};

export type BillingConfigEnv = BillingEnvironment &
  Pick<ContainerUsageMeterSecretsEnv, 'STS_BROKER_CALLER_HMAC_KEY' | 'WORKER_ENV'> & {
    STS?: BundleBinding;
    CONTAINER_BILLING_CLOUD_AGENT_USER_IDS?: string;
  };

export async function loadBillingConfig(
  env: BillingConfigEnv,
  ctx: SecretsExecutionContext
): Promise<BillingConfig> {
  const allowlist =
    env.WORKER_ENV === 'development'
      ? env.CONTAINER_BILLING_CLOUD_AGENT_USER_IDS
      : await workerSecretsFor(env.STS, { brokerProof: containerUsageMeterBrokerProof(env) }).get(
          'CONTAINER_BILLING_CLOUD_AGENT_USER_IDS',
          ctx
        );
  return billingConfigFromEnv(env, allowlist);
}

function parseRequiredAllowlist(value: string | undefined): ReadonlySet<string> | null {
  if (!value) return null;
  const values = value.split(',').map(item => item.trim());
  if (values.some(value => value.length === 0)) return null;
  return new Set(values);
}

function parseServiceAllowlist(value: string | undefined): ReadonlySet<string> | null {
  if (value === undefined) return null;
  if (value === '') return new Set();
  const values = value.split(',').map(item => item.trim());
  if (values.some(item => item.length === 0 || !SERVICE_NAME_PATTERN.test(item))) return null;
  return new Set(values);
}

function parsePayerAllowlist(value: string | undefined): ReadonlySet<string> | null {
  if (value === undefined) return null;
  if (value === '') return new Set();
  return parseRequiredAllowlist(value);
}

type ParsedCloudAgentIdList = {
  values: ReadonlySet<string>;
  invalid: boolean;
  acceptedWildcard: boolean;
};

function parseCloudAgentIdAllowlist(
  value: string | undefined,
  options: {
    idType: 'org' | 'user';
    allowWildcardOutsideProduction: boolean;
    environment: string | undefined;
  }
): ParsedCloudAgentIdList {
  if (value === undefined || value === '') {
    return { values: new Set(), invalid: false, acceptedWildcard: false };
  }
  const values = new Set<string>();
  let wildcard = false;
  for (const item of value.split(',').map(entry => entry.trim())) {
    if (item.length === 0 || WHITESPACE_PATTERN.test(item)) {
      return { values: new Set(), invalid: true, acceptedWildcard: false };
    }
    if (WILDCARD_PATTERN.test(item)) {
      if (item !== '*' || !options.allowWildcardOutsideProduction) {
        return { values: new Set(), invalid: true, acceptedWildcard: false };
      }
      wildcard = true;
      values.add('*');
      continue;
    }
    if (options.idType === 'org') {
      if (!UUID_PATTERN.test(item)) {
        return { values: new Set(), invalid: true, acceptedWildcard: false };
      }
      values.add(item.toLowerCase());
      continue;
    }
    values.add(item);
  }
  if (wildcard && !allowsWildcard(options.environment)) {
    return { values: new Set(), invalid: true, acceptedWildcard: false };
  }
  return { values, invalid: false, acceptedWildcard: wildcard };
}

function allowsWildcard(environment: string | undefined): boolean {
  return environment === 'development';
}

function isCloudAgentService(service: string): boolean {
  return service === CLOUD_AGENT_SERVICE || service.startsWith(CLOUD_AGENT_SERVICE_PREFIX);
}

/**
 * Invalid configuration deliberately leaves affected usage in shadow mode.
 * Legacy payer lists remain independent during the compatibility rollout.
 */
export function billingConfigFromEnv(
  env: BillingEnvironment,
  cloudAgentUserAllowlist?: string
): BillingConfig {
  const services = parseServiceAllowlist(env.CONTAINER_BILLING_SERVICES);
  const userIds = parsePayerAllowlist(env.CONTAINER_BILLING_USER_IDS);
  const orgIds = parsePayerAllowlist(env.CONTAINER_BILLING_ORG_IDS);
  const cloudAgentUserIds = parsePayerAllowlist(cloudAgentUserAllowlist);
  const cloudAgentOrgIds = parsePayerAllowlist(env.CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS);
  const cloudAgentExemptOrgIds = parseCloudAgentIdAllowlist(
    env.CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS,
    { idType: 'org', allowWildcardOutsideProduction: false, environment: env.WORKER_ENV }
  );
  const cloudAgentShadowUserIds = parseCloudAgentIdAllowlist(
    env.CONTAINER_BILLING_CLOUD_AGENT_SHADOW_USER_IDS,
    { idType: 'user', allowWildcardOutsideProduction: true, environment: env.WORKER_ENV }
  );
  const cloudAgentShadowOrgIds = parseCloudAgentIdAllowlist(
    env.CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS,
    { idType: 'org', allowWildcardOutsideProduction: true, environment: env.WORKER_ENV }
  );
  const warnRemainingMicrodollars = Number(env.CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS);
  const validThreshold =
    Number.isSafeInteger(warnRemainingMicrodollars) &&
    warnRemainingMicrodollars >= MINIMUM_REMAINING_MICRODOLLARS;
  const gastownEnabled =
    services !== null &&
    userIds !== null &&
    orgIds !== null &&
    (userIds.size > 0 || orgIds.size > 0) &&
    validThreshold;
  const cloudAgentEnabled =
    services !== null &&
    services.has(CLOUD_AGENT_SERVICE) &&
    cloudAgentUserIds !== null &&
    cloudAgentOrgIds !== null &&
    (cloudAgentUserIds.size > 0 || cloudAgentOrgIds.size > 0) &&
    validThreshold;
  const cloudAgentLegacyListsValid = cloudAgentUserIds !== null && cloudAgentOrgIds !== null;
  const cloudAgentConfigValid =
    services !== null &&
    !cloudAgentExemptOrgIds.invalid &&
    !cloudAgentShadowUserIds.invalid &&
    !cloudAgentShadowOrgIds.invalid;
  const config: BillingConfig = {
    services: services ?? SHADOW_ONLY_BILLING_CONFIG.services,
    userIds: userIds ?? SHADOW_ONLY_BILLING_CONFIG.userIds,
    orgIds: orgIds ?? SHADOW_ONLY_BILLING_CONFIG.orgIds,
    cloudAgentUserIds: cloudAgentLegacyListsValid
      ? cloudAgentUserIds
      : SHADOW_ONLY_BILLING_CONFIG.cloudAgentUserIds,
    cloudAgentOrgIds: cloudAgentLegacyListsValid
      ? cloudAgentOrgIds
      : SHADOW_ONLY_BILLING_CONFIG.cloudAgentOrgIds,
    cloudAgentExemptOrgIds: cloudAgentExemptOrgIds.values,
    cloudAgentShadowUserIds: cloudAgentShadowUserIds.values,
    cloudAgentShadowOrgIds: cloudAgentShadowOrgIds.values,
    cloudAgentConfigValid,
    warnRemainingMicrodollars: validThreshold
      ? warnRemainingMicrodollars
      : DEFAULT_WARN_REMAINING_MICRODOLLARS,
    enabled: gastownEnabled || cloudAgentEnabled,
  };
  if (!configurationLogged) {
    configurationLogged = true;
    const invalidFields = [
      ...(services === null ? ['CONTAINER_BILLING_SERVICES'] : []),
      ...(!validThreshold ? ['CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS'] : []),
      ...(services?.has('gastown') && userIds === null ? ['CONTAINER_BILLING_USER_IDS'] : []),
      ...(services?.has('gastown') && orgIds === null ? ['CONTAINER_BILLING_ORG_IDS'] : []),
      ...(services?.has(CLOUD_AGENT_SERVICE) &&
      (cloudAgentUserIds === null || cloudAgentOrgIds === null)
        ? [
            ...(cloudAgentUserIds === null ? ['CONTAINER_BILLING_CLOUD_AGENT_USER_IDS'] : []),
            ...(cloudAgentOrgIds === null ? ['CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS'] : []),
          ]
        : []),
      ...(cloudAgentExemptOrgIds.invalid ? ['CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS'] : []),
      ...(cloudAgentShadowUserIds.invalid ? ['CONTAINER_BILLING_CLOUD_AGENT_SHADOW_USER_IDS'] : []),
      ...(cloudAgentShadowOrgIds.invalid ? ['CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS'] : []),
    ];
    console.log(
      JSON.stringify({
        event: 'container_billing_configuration',
        enabled: config.enabled,
        services: [...config.services],
        cloudAgentUsersEnrolled: config.cloudAgentUserIds.size > 0,
        cloudAgentOrganizationsEnrolled: config.cloudAgentOrgIds.size > 0,
        warnRemainingMicrodollars: config.warnRemainingMicrodollars,
      })
    );
    if (invalidFields.length > 0) {
      console.error(
        JSON.stringify({
          event: 'container_billing_configuration_invalid',
          message: 'Invalid container billing configuration leaves affected payers in shadow mode',
          invalidFields,
          configEnabled: config.enabled,
        })
      );
    }
    const wildcardFields = [
      ...(cloudAgentShadowUserIds.acceptedWildcard
        ? ['CONTAINER_BILLING_CLOUD_AGENT_SHADOW_USER_IDS']
        : []),
      ...(cloudAgentShadowOrgIds.acceptedWildcard
        ? ['CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS']
        : []),
    ];
    if (wildcardFields.length > 0) {
      console.warn(
        JSON.stringify({
          event: 'container_billing_configuration_wildcard',
          message: 'Wildcard Cloud Agent allowlist entries are accepted outside production',
          fields: wildcardFields,
        })
      );
    }
  }
  return config;
}

export function billingModeFor(
  config: BillingConfig,
  service: string,
  subject: { type: 'user' | 'org'; id: string }
): 'shadow' | 'paid' {
  const cloudAgentService = isCloudAgentService(service);
  const serviceEnabled = cloudAgentService
    ? config.services.has(CLOUD_AGENT_SERVICE)
    : config.services.has(service);
  if (!config.enabled || !serviceEnabled) return 'shadow';
  const payerIds = cloudAgentService
    ? subject.type === 'user'
      ? config.cloudAgentUserIds
      : config.cloudAgentOrgIds
    : subject.type === 'user'
      ? config.userIds
      : config.orgIds;
  return payerIds.has(subject.id) || (cloudAgentService && payerIds.has('*')) ? 'paid' : 'shadow';
}
