import 'server-only';
import { isLoopbackHostname } from '@kilocode/web-shared/lib/loopback-host';
import {
  stsEnvironmentOfRuntime,
  type StsDeploymentRuntime,
} from '@kilocode/web-shared/lib/sts-deployment';

export const CHAOS_AUTH_AUDIENCE = 'kilo-chaos';
export const CHAOS_AUTH_WORKLOAD = 'kilo-chaos';
export const CHAOS_AUTH_CALLBACK_PATH = '/api/auth/kilo/callback';
export const CHAOS_AUTH_CALLBACK_ORIGIN_ENV = 'CHAOS_AUTH_CALLBACK_ORIGIN';

export type ChaosAuthClient = {
  audience: string;
  workload: string;
  callbackOrigin: string;
  callbackPath: string;
};

function registeredCallbackOrigin(
  runtime: StsDeploymentRuntime,
  environment: 'development' | 'production'
): string | null {
  const raw = runtime[CHAOS_AUTH_CALLBACK_ORIGIN_ENV];
  if (raw === undefined || raw === '' || raw !== raw.trim()) return null;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin !== raw || url.username !== '' || url.password !== '') return null;
  if (url.protocol === 'https:') return raw;
  if (
    environment === 'development' &&
    url.protocol === 'http:' &&
    isLoopbackHostname(url.hostname)
  ) {
    return raw;
  }
  return null;
}

/**
 * The registered Kilo Chaos client for `audience`, or null when it is not registered in this
 * deployment. The callback origin comes only from `CHAOS_AUTH_CALLBACK_ORIGIN`: production keeps
 * its registration closed by default (the manifest value is empty), an unclassified Vercel stage
 * registers nothing, and development accepts HTTPS or a loopback HTTP origin.
 */
export function chaosAuthClient(
  audience: string,
  runtime: StsDeploymentRuntime = process.env
): ChaosAuthClient | null {
  if (audience !== CHAOS_AUTH_AUDIENCE) return null;
  const environment = stsEnvironmentOfRuntime(runtime);
  if (environment === null) return null;
  const callbackOrigin = registeredCallbackOrigin(runtime, environment);
  if (callbackOrigin === null) return null;
  return {
    audience,
    workload: CHAOS_AUTH_WORKLOAD,
    callbackOrigin,
    callbackPath: CHAOS_AUTH_CALLBACK_PATH,
  };
}

/** The fixed callback URL of the registered client for `audience`, or null when unregistered. */
export function chaosAuthCallbackAction(
  audience: string,
  runtime: StsDeploymentRuntime = process.env
): string | null {
  const client = chaosAuthClient(audience, runtime);
  return client === null ? null : `${client.callbackOrigin}${client.callbackPath}`;
}
