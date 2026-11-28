import {
  resolveSwitch,
  switchFallbackMarker,
  type SettingName,
  type SettingRead,
  type SettingValue,
} from '@kilocode/sts-contracts';

/**
 * The part of a secrets client `readSwitch` uses: `createWorkerSecrets(env.STS, { settings: true })`
 * of `@kilocode/secrets-client`. One client per isolate, shared with the Worker's secret reads.
 */
export type SwitchSettings = {
  setting<N extends SettingName>(
    name: N,
    ctx?: { waitUntil(promise: Promise<unknown>): void }
  ): Promise<SettingRead<N>>;
};

/** One `switch_fallback` line per isolate, setting and state. */
const markFallback = switchFallbackMarker(fields => {
  console.warn(fields.marker, { setting: fields.setting, state: fields.state });
});

/**
 * One switch of a Worker (`@kilocode/sts-contracts` settings registry, design section 6): the
 * setting STS delivers; when the bundle holds none, the Worker's own variable read exactly as its
 * parser read it before settings existed, else the registry default; with no usable bundle, the
 * variable for a source and a `SwitchUnavailableError` for a sender or receiver, which the caller
 * answers as a retryable failure (503 for a receiver, a failed outbound call for a sender). An
 * invalid variable throws `SwitchUnavailableError` with reason `invalid_env` where today's parser
 * refused it; the caller answers that as it answers its configuration error today.
 */
export async function readSwitch<N extends SettingName>(
  env: object,
  secrets: SwitchSettings,
  name: N,
  ctx?: { waitUntil(promise: Promise<unknown>): void }
): Promise<SettingValue<N>> {
  return await resolveSwitch(name, {
    setting: <M extends SettingName>(setting: M) => secrets.setting(setting, ctx),
    env: variable => {
      const value: unknown = Reflect.get(env, variable);
      return typeof value === 'string' ? value : undefined;
    },
    onFallback: markFallback,
  });
}
