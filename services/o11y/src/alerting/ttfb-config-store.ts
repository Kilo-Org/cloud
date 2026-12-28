import { getAlertConfigDO } from './AlertConfigDO';
import type { AlertConfigDO } from './AlertConfigDO';

export {
  TtfbAlertingConfigInputSchema,
  TtfbAlertingConfigSchema,
  TtfbAlertingConfigsResponseSchema,
  TtfbAlertingConfigResponseSchema,
  type TtfbAlertingConfigInput,
  type TtfbAlertingConfig,
} from '@kilocode/app-shared/observability';
import type { TtfbAlertingConfig } from '@kilocode/app-shared/observability';

type TtfbAlertingConfigEnv = {
  ALERT_CONFIG_DO: DurableObjectNamespace<AlertConfigDO>;
};

export async function listTtfbAlertingConfigs(
  env: TtfbAlertingConfigEnv
): Promise<TtfbAlertingConfig[]> {
  const stub = getAlertConfigDO(env);
  return stub.listTtfb();
}

export async function upsertTtfbAlertingConfig(
  env: TtfbAlertingConfigEnv,
  config: TtfbAlertingConfig
): Promise<void> {
  const stub = getAlertConfigDO(env);
  await stub.upsertTtfb(config);
}

export async function deleteTtfbAlertingConfig(
  env: TtfbAlertingConfigEnv,
  model: string
): Promise<void> {
  const stub = getAlertConfigDO(env);
  await stub.removeTtfb(model);
}
