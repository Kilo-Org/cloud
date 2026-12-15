import { STS_ISSUERS, stsAdditionalIssuers, type StsEnvironment } from '@kilocode/sts-contracts';
import type { LimitConfig } from './limits';
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
} from './upstream';

/**
 * Defaults. The per-organization 600 requests/minute is the user's decision of 2026-12-04; the
 * per-caller 6000 keeps the design's 10:1 caller-to-organization ratio (design section 7.6
 * originally proposed 600 per caller and 60 per organization). The in-flight 32, the 8 MiB request
 * body, the 64 MiB response, the 10 s connect and the 25 s upstream deadline are design section
 * 7.6. Every value is configuration, not a constant.
 */
export const DEFAULT_ORG_REQUESTS_PER_MINUTE = 600;
export const DEFAULT_CALLER_REQUESTS_PER_MINUTE = 6000;
export const DEFAULT_MAX_IN_FLIGHT_PER_CALLER = 32;
export const DEFAULT_PORT = 8080;

export type EgressConfig = {
  port: number;
  /** The public origin, used in the RFC 9728 challenge of a 401. */
  publicUrl: string;
  /** The STS environments whose tokens the service accepts. */
  environments: StsEnvironment[];
  /** Further accepted STS issuers from `STS_ISSUER_SECONDARY`; empty accepts the primary alone. */
  stsAdditionalIssuers: readonly string[];
  limits: LimitConfig;
  connectTimeoutMs: number;
  upstreamTimeoutMs: number;
  maxResponseBytes: number;
};

export class ConfigurationError extends Error {
  constructor(
    readonly variable: string,
    message: string
  ) {
    super(`${variable} ${message}`);
    this.name = 'ConfigurationError';
  }
}

function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigurationError(name, 'must be a whole number');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new ConfigurationError(name, `must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function publicUrl(env: NodeJS.ProcessEnv): string {
  const raw = env.GITHUB_EGRESS_PUBLIC_URL;
  if (raw === undefined || raw === '') {
    throw new ConfigurationError('GITHUB_EGRESS_PUBLIC_URL', 'is required');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigurationError('GITHUB_EGRESS_PUBLIC_URL', 'must be an absolute URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigurationError('GITHUB_EGRESS_PUBLIC_URL', 'must use https or http');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new ConfigurationError(
      'GITHUB_EGRESS_PUBLIC_URL',
      'must have no credentials, query or fragment'
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function environments(env: NodeJS.ProcessEnv): StsEnvironment[] {
  const raw = env.GITHUB_EGRESS_STS_ENVIRONMENTS ?? 'production';
  const values = raw
    .split(',')
    .map(value => value.trim())
    .filter(value => value !== '');
  if (values.length === 0) {
    throw new ConfigurationError('GITHUB_EGRESS_STS_ENVIRONMENTS', 'must name an environment');
  }
  for (const value of values) {
    // Production only: `development` resolves to a loopback issuer, never valid on a deployed host.
    if (value !== 'production') {
      throw new ConfigurationError(
        'GITHUB_EGRESS_STS_ENVIRONMENTS',
        'must be a comma-separated list of sts environments (production only)'
      );
    }
  }
  return ['production'];
}

function secondaryIssuers(env: NodeJS.ProcessEnv): readonly string[] {
  const additional = stsAdditionalIssuers(
    'production',
    STS_ISSUERS.production,
    env.STS_ISSUER_SECONDARY
  );
  if (additional === null) {
    throw new ConfigurationError(
      'STS_ISSUER_SECONDARY',
      'must be a clean origin beside the STS issuer'
    );
  }
  return additional;
}

export function readConfig(env: NodeJS.ProcessEnv): EgressConfig {
  const limits: LimitConfig = {
    orgPerMinute: integer(
      env,
      'GITHUB_EGRESS_ORG_REQUESTS_PER_MINUTE',
      DEFAULT_ORG_REQUESTS_PER_MINUTE,
      1,
      1_000_000
    ),
    callerPerMinute: integer(
      env,
      'GITHUB_EGRESS_CALLER_REQUESTS_PER_MINUTE',
      DEFAULT_CALLER_REQUESTS_PER_MINUTE,
      1,
      1_000_000
    ),
    maxInFlightPerCaller: integer(
      env,
      'GITHUB_EGRESS_MAX_IN_FLIGHT_PER_CALLER',
      DEFAULT_MAX_IN_FLIGHT_PER_CALLER,
      1,
      10_000
    ),
  };
  // The per-caller budget covers every organization of that caller, so it must not be the tighter
  // of the two; equal values would deny every second organization's first request.
  if (limits.callerPerMinute <= limits.orgPerMinute) {
    throw new ConfigurationError(
      'GITHUB_EGRESS_CALLER_REQUESTS_PER_MINUTE',
      'must be greater than GITHUB_EGRESS_ORG_REQUESTS_PER_MINUTE'
    );
  }
  return {
    port: integer(env, 'GITHUB_EGRESS_PORT', DEFAULT_PORT, 1, 65_535),
    publicUrl: publicUrl(env),
    environments: environments(env),
    stsAdditionalIssuers: secondaryIssuers(env),
    limits,
    connectTimeoutMs: integer(
      env,
      'GITHUB_EGRESS_CONNECT_TIMEOUT_MS',
      DEFAULT_CONNECT_TIMEOUT_MS,
      1_000,
      120_000
    ),
    upstreamTimeoutMs: integer(
      env,
      'GITHUB_EGRESS_UPSTREAM_TIMEOUT_MS',
      DEFAULT_UPSTREAM_TIMEOUT_MS,
      1_000,
      120_000
    ),
    maxResponseBytes: integer(
      env,
      'GITHUB_EGRESS_MAX_RESPONSE_BYTES',
      DEFAULT_MAX_RESPONSE_BYTES,
      1_024,
      1_073_741_824
    ),
  };
}
