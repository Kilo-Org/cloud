import type { TtfbAlertingConfig } from '@kilocode/worker-utils';
import { getAlertConfigDO } from './AlertConfigDO';
import type { AlertConfigDO } from './AlertConfigDO';

export { TtfbAlertingConfigInputSchema, TtfbAlertingConfigSchema } from '@kilocode/worker-utils';
export type { TtfbAlertingConfig };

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
