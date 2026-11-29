import 'server-only';
import {
  resolveSwitch,
  switchFallbackMarker,
  type SettingName,
  type SettingRead,
  type SettingValue,
} from '@kilocode/sts-contracts';
import type { StsSettingReader } from '@kilocode/web-shared/lib/sts-secret-transport';

/**
 * Switches of a Vercel deployment of `apps/web` or `apps/ai-gateway` (`@kilocode/sts-contracts`
 * settings registry, design section 6). This module stays light: the STS transport (secrets
 * client, Vercel OIDC exchange, Runtime Cache) loads on the first switch read only.
 */

/** One `switch_fallback` line per process, setting and state. */
const markFallback = switchFallbackMarker(fields => {
  console.warn(fields.marker, { setting: fields.setting, state: fields.state });
});

/**
 * A switch reader over a setting reader that loads on first use. A load or deployment-check
 * failure reads as `unavailable` (the setting reader is forgotten, so the next read loads again):
 * a source then reads its variable, a sender or receiver throws `SwitchUnavailableError`.
 */
export function createSwitchReader(options: {
  load: () => Promise<StsSettingReader>;
  env: (variable: string) => string | undefined;
}): <N extends SettingName>(name: N) => Promise<SettingValue<N>> {
  let loading: Promise<StsSettingReader> | null = null;
  const setting = async <N extends SettingName>(name: N): Promise<SettingRead<N>> => {
    try {
      loading ??= options.load();
      const read = await loading;
      return await read(name);
    } catch (error) {
      loading = null;
      console.warn('sts switch: setting read failed', {
        setting: name,
        reason: error instanceof Error ? error.name : 'unknown',
      });
      return { state: 'unavailable' };
    }
  };
  return async name =>
    await resolveSwitch(name, { setting, env: options.env, onFallback: markFallback });
}

/** Create once per deployment module, before activating any of the pinned settings. */
export function createVercelSwitchReader(requiredSettings: readonly SettingName[]) {
  const pins = [...requiredSettings];
  return createSwitchReader({
    load: async () => {
      // Load only on first read so a deployment that reads no switch never loads the transport.
      const { createVercelStsSettingReader } =
        await import('@kilocode/web-shared/lib/sts-secret-transport');
      return createVercelStsSettingReader(pins);
    },
    env: variable => process.env[variable],
  });
}

const shipped = createVercelSwitchReader([]);

/**
 * One switch: the setting STS delivers to this deployment; when the bundle holds none, the
 * deployment's variable read exactly as its parser read it before settings existed, else the
 * registry default; with no usable bundle, the variable for a source and a `SwitchUnavailableError`
 * (reason `unavailable`, retryable) for a sender or receiver. The caller answers that as a
 * retryable failure: a 503 for a receiver, a failed outbound call for a sender.
 */
export async function readSwitch<N extends SettingName>(name: N): Promise<SettingValue<N>> {
  return await shipped(name);
}
