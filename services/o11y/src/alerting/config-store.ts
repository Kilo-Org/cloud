import { getAlertConfigDO } from './AlertConfigDO';
import type { AlertConfigDO } from './AlertConfigDO';

export {
  AlertingConfigInputSchema,
  AlertingConfigSchema,
  AlertingConfigsResponseSchema,
  AlertingConfigResponseSchema,
  AlertingConfigDeleteResponseSchema,
  type AlertingConfigInput,
  type AlertingConfig,
} from '@kilocode/app-shared/observability';
import type { AlertingConfig } from '@kilocode/app-shared/observability';

type AlertingConfigEnv = {
  ALERT_CONFIG_DO: DurableObjectNamespace<AlertConfigDO>;
};

export async function getAlertingConfig(
  env: AlertingConfigEnv,
  model: string
): Promise<AlertingConfig | null> {
  const stub = getAlertConfigDO(env);
  return stub.get(model);
}

export async function listAlertingConfigs(env: AlertingConfigEnv): Promise<AlertingConfig[]> {
  const stub = getAlertConfigDO(env);
  return stub.list();
}

export async function upsertAlertingConfig(
  env: AlertingConfigEnv,
  config: AlertingConfig
): Promise<void> {
  const stub = getAlertConfigDO(env);
  await stub.upsert(config);
}

export async function deleteAlertingConfig(env: AlertingConfigEnv, model: string): Promise<void> {
  const stub = getAlertConfigDO(env);
  await stub.remove(model);
}
