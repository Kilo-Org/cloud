import type { BundleBinding } from '@kilocode/secrets-client';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import type { Env, UtsConfig } from '../env';
import { type ManagerConfig, managerConfig } from '../manager/config';
import { rotationSecretBinding } from './secrets';

/**
 * The identity-store login rotation (design 5.2). Each pool is one Hyperdrive config with two
 * logins; the job rotates the login that the config does not use, then switches the config to it.
 */
export const ROTATION_POOLS = ['app', 'pat', 'reader'] as const;
export type RotationPool = (typeof ROTATION_POOLS)[number];

export const LOGIN_NAMES = [
  'uts_app_a',
  'uts_app_b',
  'uts_pat_a',
  'uts_pat_b',
  'uts_reader_a',
  'uts_reader_b',
] as const;
export type LoginName = (typeof LOGIN_NAMES)[number];

export const POOL_LOGINS: Readonly<Record<RotationPool, readonly [LoginName, LoginName]>> = {
  app: ['uts_app_a', 'uts_app_b'],
  pat: ['uts_pat_a', 'uts_pat_b'],
  reader: ['uts_reader_a', 'uts_reader_b'],
};

/** The Cloudflare account that holds the Worker and its Hyperdrive configs (wrangler.jsonc). */
export const CLOUDFLARE_ACCOUNT_ID = 'e115e769bcdd4c3d66af59d3332cb394';

const CLOUDFLARE_API = 'https://api.cloudflare.com';

/**
 * The Hyperdrive config of each pool, as wrangler.jsonc binds them (`IDENTITY_STORE`,
 * `IDENTITY_STORE_PAT`, `IDENTITY_STORE_REPLICA`); test/repo checks that the two agree.
 * Development names the ids of wrangler.dev.jsonc, which only a local stand-in API knows.
 */
export const HYPERDRIVE_CONFIG_IDS: Readonly<
  Record<UtsEnvironment, Readonly<Record<RotationPool, string>>>
> = {
  production: {
    app: '314ea5eee7314e09b59728ff5453e9d9',
    pat: 'f041609cd77043d7b81bdd9265f46cec',
    reader: '4194e3ece2b442e381ec6d82f9bc0dcf',
  },
  development: {
    app: 'uts-local-identity-store',
    pat: 'uts-local-identity-store-pat',
    reader: 'uts-local-identity-store-replica',
  },
};

// The single import login is provisioned separately and is not switched by the rotation job.
export const IMPORT_HYPERDRIVE_CONFIG_IDS = {
  production: '2aae2941dad84879ba75a7a03057c718',
  development: 'uts-local-identity-store-import',
} as const;

// The operator config serves emergency signing-key removal and is deployed in production only.
export const OPERATOR_HYPERDRIVE_CONFIG_IDS = {
  production: '124aebc4100a4237a10ecdb44ff70264',
} as const;

/**
 * The origin each pool's config must hold before the job sends it a password: the primary's direct
 * endpoint for app and pat, the replica's for reader. The job refuses to `ALTER` through, or `PATCH`,
 * a config whose origin differs, so a config edited to another host never receives a login's
 * password. Production stays `null` until the rotation phase pins its identity-store
 * hosts here in a reviewed change; until then the job reports it misconfigured. Development
 * accepts only a loopback host.
 */
export type OriginPin =
  | { kind: 'exact'; host: string; port: number; database: string }
  | { kind: 'loopback' };

export const ORIGIN_PINS: Readonly<
  Record<UtsEnvironment, Readonly<Record<RotationPool, OriginPin>> | null>
> = {
  production: null,
  development: {
    app: { kind: 'loopback' },
    pat: { kind: 'loopback' },
    reader: { kind: 'loopback' },
  },
};

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost';
}

export function originMatches(
  pin: OriginPin,
  origin: { host: string; port: number; database: string }
): boolean {
  return pin.kind === 'loopback'
    ? isLoopbackHost(origin.host)
    : origin.host === pin.host && origin.port === pin.port && origin.database === pin.database;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Every interval the job waits on. */
export type RotationTiming = {
  /** A pool rotates again this long after its last switch (design 4.5: 30 days). */
  periodMs: number;
  /** Two config switches stay at least this far apart (design 5.2: 5 minutes). */
  switchSpacingMs: number;
  /** The fallback `describeSecret` check while an approval waits (design 5.2: hourly). */
  approvalCheckMs: number;
  /** An approval that waits this long raises an alert, repeated once a day (design 5.2: 24 hours). */
  approvalAlertMs: number;
  /**
   * A change request still missing after this long counts as rejected or expired: the cycle asks
   * again under a new name with the same password.
   */
  approvalExpiryMs: number;
  /** The wait after a retryable failure (a timeout, a 5xx, a lost connection); at least 1 minute deployed. */
  retryMs: number;
  /** The wait after a refusal, which needs a configuration fix: it logs an error each time. */
  refusedRetryMs: number;
  /** Config switches run only inside this UTC hour range, `[start, end)`; null runs at any hour. */
  offPeakUtcHours: { start: number; end: number } | null;
};

/** 30 days, the code default period of a deployed rotation, and of development unless it names its own. */
export const DEFAULT_ROTATION_PERIOD_MS = 30 * DAY_MS;

export const DEPLOYED_TIMING: RotationTiming = {
  periodMs: DEFAULT_ROTATION_PERIOD_MS,
  switchSpacingMs: 5 * MINUTE_MS,
  approvalCheckMs: HOUR_MS,
  approvalAlertMs: DAY_MS,
  approvalExpiryMs: 3 * DAY_MS,
  retryMs: MINUTE_MS,
  refusedRetryMs: HOUR_MS,
  offPeakUtcHours: { start: 2, end: 5 },
};

/**
 * Development shortens every wait to at most the period that `LOGIN_ROTATION_PERIOD_SECONDS`
 * names, so the local end-to-end run can rotate twice in a minute; it has no off-peak window.
 */
export function developmentTiming(periodMs: number): RotationTiming {
  return {
    periodMs,
    switchSpacingMs: Math.min(DEPLOYED_TIMING.switchSpacingMs, periodMs),
    approvalCheckMs: Math.min(DEPLOYED_TIMING.approvalCheckMs, periodMs),
    approvalAlertMs: Math.min(DEPLOYED_TIMING.approvalAlertMs, periodMs * 24),
    approvalExpiryMs: Math.min(DEPLOYED_TIMING.approvalExpiryMs, periodMs * 72),
    retryMs: Math.min(DEPLOYED_TIMING.retryMs, periodMs),
    refusedRetryMs: Math.min(DEPLOYED_TIMING.refusedRetryMs, periodMs),
    offPeakUtcHours: null,
  };
}

export type RotationSettings =
  /** `LOGIN_ROTATION` is not `on`: the cron does not touch the job. */
  | { status: 'off' }
  /** On, but a binding or the manager is missing: the cron logs it and does nothing else. */
  | { status: 'misconfigured'; missing: readonly string[] }
  | {
      status: 'on';
      timing: RotationTiming;
      manager: ManagerConfig;
      credentials: BundleBinding;
      cloudflare: {
        baseUrl: string;
        accountId: string;
        configIds: Readonly<Record<RotationPool, string>>;
      };
      pins: Readonly<Record<RotationPool, OriginPin>>;
    };

/**
 * The per-environment switch. The job runs only where `LOGIN_ROTATION` is `on`; every deployed
 * block of wrangler.jsonc sets it to `off`, so a deploy changes nothing until an operator turns it
 * on for one environment.
 */
export function rotationSettings(env: Env, config: UtsConfig): RotationSettings {
  if (config.loginRotation.status === 'off') return { status: 'off' };
  const missing: string[] = [];
  if (env.IDENTITY_STORE === undefined) missing.push('IDENTITY_STORE');
  if (env.IDENTITY_STORE_PAT === undefined) missing.push('IDENTITY_STORE_PAT');
  if (env.IDENTITY_STORE_REPLICA === undefined) missing.push('IDENTITY_STORE_REPLICA');
  const manager = managerConfig(config);
  if (manager === null) missing.push('MANAGER_BASE_URL');
  const development = config.environment === 'development';
  const credentials = rotationSecretBinding(env, config.environment);
  if (credentials === undefined) {
    missing.push(development ? 'UTS_LOCAL_ROTATION_SECRETS' : 'STS_ROTATION');
  }
  const baseUrl = development ? config.loginRotation.cloudflareBaseUrl : CLOUDFLARE_API;
  if (baseUrl === null) missing.push('CLOUDFLARE_API_BASE_URL');
  const pins = ORIGIN_PINS[config.environment];
  if (pins === null) missing.push('ORIGIN_PINS');
  if (
    manager === null ||
    credentials === undefined ||
    baseUrl === null ||
    pins === null ||
    missing.length > 0
  ) {
    return { status: 'misconfigured', missing };
  }
  return {
    status: 'on',
    timing: development ? developmentTiming(config.loginRotation.periodMs) : DEPLOYED_TIMING,
    manager,
    credentials,
    cloudflare: {
      baseUrl,
      accountId: CLOUDFLARE_ACCOUNT_ID,
      configIds: HYPERDRIVE_CONFIG_IDS[config.environment],
    },
    pins,
  };
}
