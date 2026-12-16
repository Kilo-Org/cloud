import {
  workerSecretsFor,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { containerUsageMeterBrokerProof, type ContainerUsageMeterSecretsEnv } from './secrets';

export const MINIMUM_REMAINING_MICRODOLLARS = 5_000_000;
const DEFAULT_WARN_REMAINING_MICRODOLLARS = 10_000_000;
const CLOUD_AGENT_SERVICE_PREFIX = 'cloud-agent-next-';
let configurationLogged = false;

export type BillingConfig = {
  services: ReadonlySet<string>;
  userIds: ReadonlySet<string>;
  orgIds: ReadonlySet<string>;
  cloudAgentUserIds: ReadonlySet<string>;
  cloudAgentOrgIds: ReadonlySet<string>;
  warnRemainingMicrodollars: number;
  enabled: boolean;
};

export const SHADOW_ONLY_BILLING_CONFIG: BillingConfig = {
  services: new Set(),
  userIds: new Set(),
  orgIds: new Set(),
  cloudAgentUserIds: new Set(),
  cloudAgentOrgIds: new Set(),
  warnRemainingMicrodollars: DEFAULT_WARN_REMAINING_MICRODOLLARS,
  enabled: false,
};

type BillingEnvironment = {
  CONTAINER_BILLING_SERVICES?: string;
  CONTAINER_BILLING_USER_IDS?: string;
  CONTAINER_BILLING_ORG_IDS?: string;
  CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS?: string;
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

function parsePayerAllowlist(value: string | undefined): ReadonlySet<string> | null {
  if (value === undefined) return null;
  if (value === '') return new Set();
  return parseRequiredAllowlist(value);
}

/**
 * Invalid configuration deliberately leaves all usage in shadow mode. Payer
 * lists are independent, so a personal canary does not enable organization billing.
 */
export function billingConfigFromEnv(
  env: BillingEnvironment,
  cloudAgentUserAllowlist?: string
): BillingConfig {
  const services = parseRequiredAllowlist(env.CONTAINER_BILLING_SERVICES);
  const userIds = parsePayerAllowlist(env.CONTAINER_BILLING_USER_IDS);
  const orgIds = parsePayerAllowlist(env.CONTAINER_BILLING_ORG_IDS);
  const cloudAgentUserIds = parsePayerAllowlist(cloudAgentUserAllowlist);
  const cloudAgentOrgIds = parsePayerAllowlist(env.CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS);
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
    cloudAgentUserIds !== null &&
    cloudAgentOrgIds !== null &&
    (cloudAgentUserIds.size > 0 || cloudAgentOrgIds.size > 0) &&
    validThreshold;
  const cloudAgentListsAreValid = cloudAgentUserIds !== null && cloudAgentOrgIds !== null;
  const config: BillingConfig = {
    services: services ?? SHADOW_ONLY_BILLING_CONFIG.services,
    userIds: userIds ?? SHADOW_ONLY_BILLING_CONFIG.userIds,
    orgIds: orgIds ?? SHADOW_ONLY_BILLING_CONFIG.orgIds,
    cloudAgentUserIds: cloudAgentListsAreValid
      ? cloudAgentUserIds
      : SHADOW_ONLY_BILLING_CONFIG.cloudAgentUserIds,
    cloudAgentOrgIds: cloudAgentListsAreValid
      ? cloudAgentOrgIds
      : SHADOW_ONLY_BILLING_CONFIG.cloudAgentOrgIds,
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
      ...((services?.has('cloud-agent-next') ||
        [...(services ?? [])].some(service => service.startsWith(CLOUD_AGENT_SERVICE_PREFIX))) &&
      !cloudAgentListsAreValid
        ? [
            ...(cloudAgentUserIds === null ? ['CONTAINER_BILLING_CLOUD_AGENT_USER_IDS'] : []),
            ...(cloudAgentOrgIds === null ? ['CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS'] : []),
          ]
        : []),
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
  }
  return config;
}

export function billingModeFor(
  config: BillingConfig,
  service: string,
  subject: { type: 'user' | 'org'; id: string }
): 'shadow' | 'paid' {
  const isCloudAgentService = service.startsWith(CLOUD_AGENT_SERVICE_PREFIX);
  const serviceEnabled =
    config.services.has(service) ||
    (isCloudAgentService && config.services.has('cloud-agent-next'));
  if (!config.enabled || !serviceEnabled) return 'shadow';
  const payerIds = isCloudAgentService
    ? subject.type === 'user'
      ? config.cloudAgentUserIds
      : config.cloudAgentOrgIds
    : subject.type === 'user'
      ? config.userIds
      : config.orgIds;
  return payerIds.has(subject.id) || (isCloudAgentService && payerIds.has('*')) ? 'paid' : 'shadow';
}
