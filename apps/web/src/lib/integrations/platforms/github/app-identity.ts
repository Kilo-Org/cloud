/**
 * Verified GitHub App id to bot user id pairs for the thread resolver.
 *
 * An app-written review comment carries the app's bot user as `user.id`, and
 * GitHub's review-comment payload exposes no app id. The previous lookup read
 * `GET /app` with an App JWT to learn the app slug, then looked up the public
 * bot user; the App owner's IP allow list refuses `GET /app` from the web
 * deployment, so no GitHub opt-in could build a binding.
 *
 * The canonical app ids and bot user ids live once in `config/env/*.yaml` and
 * are fanned out to the Vercel app and the Workers that share the identity.
 * This module loads those manifests synchronously, validates the values, and
 * builds the verified pairs. Verified against GitHub's public app and user
 * metadata on 2026-12-11:
 *
 * - standard production app -> `kilo-code-bot` bot account
 * - standard development app -> `kilo-code-local-dev` bot account
 * - lite production app -> `kiloconnect-lite` bot account
 *
 * A missing, malformed, or unlisted app id fails closed. In development only
 * (`NODE_ENV === 'development'`), an unlisted app id may supply its numeric
 * `GITHUB_APP_BOT_USER_ID` (or `GITHUB_LITE_APP_BOT_USER_ID`) so a personal
 * dev GitHub App works locally. The caller leaves the thread unresolved and
 * never falls back to a login.
 */
import fs from 'node:fs';
import path from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { getGitHubAppId, type GitHubAppType } from './app-selector';

export type GitHubAppIdentityFailure = 'app_id_missing' | 'app_id_invalid' | 'app_id_unknown';

export class GitHubAppIdentityError extends Error {
  readonly reason: GitHubAppIdentityFailure;

  constructor(reason: GitHubAppIdentityFailure) {
    super(`GitHub App identity rejected: ${reason}`);
    this.name = 'GitHubAppIdentityError';
    this.reason = reason;
  }
}

export class GitHubAppIdentityConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubAppIdentityConfigurationError';
  }
}

export type VerifiedGitHubAppIdentity = {
  readonly appId: string;
  readonly botUserId: string;
};

export type LoadedGitHubAppIdentities = {
  readonly standard: {
    readonly production: VerifiedGitHubAppIdentity;
    readonly development: VerifiedGitHubAppIdentity;
  };
  readonly lite: {
    readonly production: VerifiedGitHubAppIdentity;
  };
  readonly botUserIds: {
    readonly standard: { readonly production: string; readonly development: string };
    readonly lite: { readonly production: string };
  };
  readonly verifiedBotUserIds: Readonly<Record<GitHubAppType, Readonly<Record<string, string>>>>;
};

const TRACKED_KEYS = new Set([
  'GITHUB_APP_ID',
  'GITHUB_LITE_APP_ID',
  'GITHUB_APP_BOT_USER_ID',
  'GITHUB_LITE_APP_BOT_USER_ID',
]);

const WEB_TARGET = 'vercel:kilocode-app';
const GIT_TOKEN_TARGET = 'worker:git-token-service';
const CLOUD_AGENT_TARGET = 'worker:cloud-agent-next';
const GIT_TOKEN_DEV_TARGET = 'worker:git-token-service-dev';
const CLOUD_AGENT_DEV_TARGET = 'worker:cloud-agent-next-dev';

const PRODUCTION_TARGETS = [WEB_TARGET, GIT_TOKEN_TARGET, CLOUD_AGENT_TARGET] as const;
const DEVELOPMENT_TARGETS = [GIT_TOKEN_DEV_TARGET, CLOUD_AGENT_DEV_TARGET] as const;
const ALL_TARGETS = [...PRODUCTION_TARGETS, ...DEVELOPMENT_TARGETS] as const;
const REQUIRED_TARGET_SET: ReadonlySet<string> = new Set(ALL_TARGETS);

type ResolvedBucket = {
  dev: Map<string, string>;
  production: Map<string, string>;
};

type Binding = {
  target?: unknown;
  as?: unknown;
  only?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveManifestDir(manifestDir?: string): string {
  if (manifestDir) return manifestDir;
  const candidates = [
    path.resolve(process.cwd(), '..', '..', 'config', 'env'),
    path.resolve(process.cwd(), 'config', 'env'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // Try the next layout.
    }
  }
  throw new GitHubAppIdentityConfigurationError(
    'Unable to locate config/env manifest directory for GitHub App identities'
  );
}

function readManifestFiles(manifestDir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(manifestDir, { withFileTypes: true });
  } catch {
    throw new GitHubAppIdentityConfigurationError(
      `Unable to read config/env manifest directory: ${manifestDir}`
    );
  }
  return entries
    .filter(
      entry => entry.isFile() && (entry.name.endsWith('.yaml') || entry.name.endsWith('.yml'))
    )
    .map(entry => entry.name)
    .sort()
    .map(name => path.join(manifestDir, name));
}

function requireNumeric(value: string | undefined, label: string): string {
  if (value === undefined || value.length === 0) {
    throw new GitHubAppIdentityConfigurationError(`Missing ${label} in config/env manifests`);
  }
  if (!/^\d+$/.test(value)) {
    throw new GitHubAppIdentityConfigurationError(
      `${label} must be a numeric GitHub identifier in config/env manifests`
    );
  }
  return value;
}

/**
 * Loads the verified GitHub App identity pairs from the centralized env
 * manifests, validating numeric values, non-colliding app types, and parity
 * across the Vercel app and the production/development Workers.
 */
export function loadVerifiedGitHubAppIdentities(manifestDir?: string): LoadedGitHubAppIdentities {
  const resolved = new Map<string, ResolvedBucket>();
  for (const targetId of ALL_TARGETS) {
    resolved.set(targetId, { dev: new Map(), production: new Map() });
  }

  const setValue = (
    targetId: string,
    env: 'dev' | 'production',
    key: string,
    value: string,
    source: string
  ): void => {
    const bucket = resolved.get(targetId);
    if (!bucket) return;
    const envBucket = env === 'dev' ? bucket.dev : bucket.production;
    if (envBucket.has(key)) {
      throw new GitHubAppIdentityConfigurationError(
        `Duplicate ${env} binding for ${key} on ${targetId} in ${source}`
      );
    }
    envBucket.set(key, value);
  };

  for (const filePath of readManifestFiles(resolveManifestDir(manifestDir))) {
    let parsed: unknown;
    try {
      parsed = loadYaml(fs.readFileSync(filePath, 'utf8'));
    } catch {
      throw new GitHubAppIdentityConfigurationError(
        `Unable to parse config/env manifest: ${path.basename(filePath)}`
      );
    }
    if (!isRecord(parsed)) continue;
    const vars = parsed.vars;
    if (!isRecord(vars)) continue;

    for (const [canonicalKey, rawEntry] of Object.entries(vars)) {
      if (!isRecord(rawEntry)) continue;
      const rawTargets = rawEntry.targets;
      if (!Array.isArray(rawTargets)) continue;
      const devValue =
        typeof rawEntry.value === 'string'
          ? rawEntry.value
          : typeof rawEntry.dev === 'string'
            ? rawEntry.dev
            : undefined;
      const productionValue =
        typeof rawEntry.value === 'string'
          ? rawEntry.value
          : typeof rawEntry.production === 'string'
            ? rawEntry.production
            : undefined;

      for (const rawBinding of rawTargets) {
        let binding: Binding = {};
        if (typeof rawBinding === 'string') {
          binding = { target: rawBinding };
        } else if (isRecord(rawBinding)) {
          binding = rawBinding as Binding;
        }
        const targetId = binding.target;
        if (typeof targetId !== 'string' || !REQUIRED_TARGET_SET.has(targetId)) {
          continue;
        }
        const key = typeof binding.as === 'string' ? binding.as : canonicalKey;
        if (!TRACKED_KEYS.has(key)) continue;

        let allowed: readonly string[] = ['dev', 'production'];
        if (binding.only !== undefined) {
          const only = binding.only;
          if (!Array.isArray(only) || !only.every(entry => typeof entry === 'string')) {
            throw new GitHubAppIdentityConfigurationError(
              `Invalid only filter for ${key} on ${targetId} in ${path.basename(filePath)}`
            );
          }
          allowed = only;
        }

        if (devValue !== undefined && allowed.includes('dev')) {
          setValue(targetId, 'dev', key, devValue, path.basename(filePath));
        }
        if (productionValue !== undefined && allowed.includes('production')) {
          setValue(targetId, 'production', key, productionValue, path.basename(filePath));
        }
      }
    }
  }

  const devValue = (targetId: string, key: string): string | undefined =>
    resolved.get(targetId)?.dev.get(key);
  const prodValue = (targetId: string, key: string): string | undefined =>
    resolved.get(targetId)?.production.get(key);

  const requireEqualOnProductionTargets = (
    key: string,
    targets: readonly string[],
    label: string
  ): string => {
    const canonical = requireNumeric(prodValue(WEB_TARGET, key), label);
    for (const targetId of targets) {
      const value = requireNumeric(prodValue(targetId, key), `${label} on ${targetId}`);
      if (value !== canonical) {
        throw new GitHubAppIdentityConfigurationError(
          `${label} diverges across Vercel and Worker targets (${targetId})`
        );
      }
    }
    return canonical;
  };

  const standardProductionAppId = requireEqualOnProductionTargets(
    'GITHUB_APP_ID',
    [WEB_TARGET, GIT_TOKEN_TARGET],
    'standard production GitHub App ID'
  );
  for (const targetId of ALL_TARGETS) {
    const value = prodValue(targetId, 'GITHUB_APP_ID');
    if (value === undefined) continue;
    requireNumeric(value, `standard production GitHub App ID on ${targetId}`);
    if (value !== standardProductionAppId) {
      throw new GitHubAppIdentityConfigurationError(
        `standard production GitHub App ID diverges across Vercel and Worker targets (${targetId})`
      );
    }
  }

  const standardDevelopmentAppId = requireNumeric(
    devValue(WEB_TARGET, 'GITHUB_APP_ID'),
    'standard development GitHub App ID'
  );
  for (const targetId of ALL_TARGETS) {
    const value = requireNumeric(
      devValue(targetId, 'GITHUB_APP_ID'),
      `standard development GitHub App ID on ${targetId}`
    );
    if (value !== standardDevelopmentAppId) {
      throw new GitHubAppIdentityConfigurationError(
        `standard development GitHub App ID diverges across Vercel and Worker targets (${targetId})`
      );
    }
  }

  const standardProductionBotUserId = requireEqualOnProductionTargets(
    'GITHUB_APP_BOT_USER_ID',
    PRODUCTION_TARGETS,
    'standard production GitHub App bot user ID'
  );

  const standardDevelopmentBotUserId = requireNumeric(
    devValue(WEB_TARGET, 'GITHUB_APP_BOT_USER_ID'),
    'standard development GitHub App bot user ID'
  );
  for (const targetId of ALL_TARGETS) {
    const value = requireNumeric(
      devValue(targetId, 'GITHUB_APP_BOT_USER_ID'),
      `standard development GitHub App bot user ID on ${targetId}`
    );
    if (value !== standardDevelopmentBotUserId) {
      throw new GitHubAppIdentityConfigurationError(
        `standard development GitHub App bot user ID diverges across Vercel and Worker targets (${targetId})`
      );
    }
  }
  for (const targetId of DEVELOPMENT_TARGETS) {
    const value = requireNumeric(
      prodValue(targetId, 'GITHUB_APP_BOT_USER_ID'),
      `standard development GitHub App bot user ID on ${targetId}`
    );
    if (value !== standardDevelopmentBotUserId) {
      throw new GitHubAppIdentityConfigurationError(
        `standard development GitHub App bot user ID diverges across Vercel and Worker targets (${targetId})`
      );
    }
  }
  for (const targetId of PRODUCTION_TARGETS) {
    const value = requireNumeric(
      prodValue(targetId, 'GITHUB_APP_BOT_USER_ID'),
      `standard production GitHub App bot user ID on ${targetId}`
    );
    if (value !== standardProductionBotUserId) {
      throw new GitHubAppIdentityConfigurationError(
        `standard production GitHub App bot user ID diverges across Vercel and Worker targets (${targetId})`
      );
    }
  }

  const liteProductionAppId = requireEqualOnProductionTargets(
    'GITHUB_LITE_APP_ID',
    [WEB_TARGET, GIT_TOKEN_TARGET],
    'lite production GitHub App ID'
  );
  for (const targetId of ALL_TARGETS) {
    const value = prodValue(targetId, 'GITHUB_LITE_APP_ID');
    if (value === undefined) continue;
    requireNumeric(value, `lite production GitHub App ID on ${targetId}`);
    if (value !== liteProductionAppId) {
      throw new GitHubAppIdentityConfigurationError(
        `lite production GitHub App ID diverges across Vercel and Worker targets (${targetId})`
      );
    }
  }

  const liteProductionBotUserId = requireEqualOnProductionTargets(
    'GITHUB_LITE_APP_BOT_USER_ID',
    PRODUCTION_TARGETS,
    'lite production GitHub App bot user ID'
  );
  for (const targetId of DEVELOPMENT_TARGETS) {
    const value = prodValue(targetId, 'GITHUB_LITE_APP_BOT_USER_ID');
    if (value === undefined || value === '') continue;
    requireNumeric(value, `lite GitHub App bot user ID on ${targetId}`);
    if (value !== liteProductionBotUserId) {
      throw new GitHubAppIdentityConfigurationError(
        `lite GitHub App bot user ID diverges across Vercel and Worker targets (${targetId})`
      );
    }
  }

  if (
    liteProductionAppId === standardProductionAppId ||
    liteProductionAppId === standardDevelopmentAppId
  ) {
    throw new GitHubAppIdentityConfigurationError(
      'GitHub App ID collides between standard and lite app types'
    );
  }
  if (standardProductionAppId === standardDevelopmentAppId) {
    throw new GitHubAppIdentityConfigurationError(
      'Standard production and development GitHub App IDs must differ'
    );
  }
  if (
    liteProductionBotUserId === standardProductionBotUserId ||
    liteProductionBotUserId === standardDevelopmentBotUserId
  ) {
    throw new GitHubAppIdentityConfigurationError(
      'GitHub App bot user ID collides between standard and lite app types'
    );
  }
  if (standardProductionBotUserId === standardDevelopmentBotUserId) {
    throw new GitHubAppIdentityConfigurationError(
      'Standard production and development GitHub App bot user IDs must differ'
    );
  }

  const botUserIds = {
    standard: {
      production: standardProductionBotUserId,
      development: standardDevelopmentBotUserId,
    },
    lite: {
      production: liteProductionBotUserId,
    },
  } as const;

  const verifiedBotUserIds: Readonly<Record<GitHubAppType, Readonly<Record<string, string>>>> = {
    standard: {
      [standardProductionAppId]: standardProductionBotUserId,
      [standardDevelopmentAppId]: standardDevelopmentBotUserId,
    },
    lite: {
      [liteProductionAppId]: liteProductionBotUserId,
    },
  };

  return {
    standard: {
      production: {
        appId: standardProductionAppId,
        botUserId: standardProductionBotUserId,
      },
      development: {
        appId: standardDevelopmentAppId,
        botUserId: standardDevelopmentBotUserId,
      },
    },
    lite: {
      production: {
        appId: liteProductionAppId,
        botUserId: liteProductionBotUserId,
      },
    },
    botUserIds,
    verifiedBotUserIds,
  };
}

const loadedIdentities = loadVerifiedGitHubAppIdentities();

/**
 * Canonical GitHub App bot user ids for Kilo's apps, derived from the
 * centralized `config/env/*.yaml` manifests.
 */
export const KILO_GITHUB_APP_BOT_USER_IDS = loadedIdentities.botUserIds;

const VERIFIED_GITHUB_APP_BOT_USER_IDS = loadedIdentities.verifiedBotUserIds;

/**
 * In development only, returns a configured numeric `GITHUB_APP_BOT_USER_ID` (or
 * `GITHUB_LITE_APP_BOT_USER_ID`) for a personal dev GitHub App. Always returns `undefined`
 * outside `NODE_ENV === 'development'` or when the value is missing/non-numeric.
 */
export function getDevelopmentGitHubAppBotUserId(
  appType: GitHubAppType = 'standard'
): string | undefined {
  if (process.env.NODE_ENV !== 'development') return undefined;
  const configuredBotUserId = (
    appType === 'lite'
      ? process.env.GITHUB_LITE_APP_BOT_USER_ID
      : process.env.GITHUB_APP_BOT_USER_ID
  )?.trim();
  return configuredBotUserId && /^\d+$/.test(configuredBotUserId) ? configuredBotUserId : undefined;
}

/**
 * The standard app's bot user id for the current environment. In development a
 * valid numeric `GITHUB_APP_BOT_USER_ID` override wins; otherwise the verified
 * standard development id is used. Outside development this is the canonical
 * standard production id.
 */
export function getStandardGitHubAppBotUserIdForEnv(): string {
  if (process.env.NODE_ENV !== 'development') {
    return KILO_GITHUB_APP_BOT_USER_IDS.standard.production;
  }
  return (
    getDevelopmentGitHubAppBotUserId('standard') ??
    KILO_GITHUB_APP_BOT_USER_IDS.standard.development
  );
}

/**
 * The immutable bot user id this deployment's app writes review comments as.
 * Throws `GitHubAppIdentityError` when the configured app id is not a verified
 * pair for this app type.
 */
export function getGitHubAppBotUserId(appType: GitHubAppType = 'standard'): string {
  const appId = getGitHubAppId(appType).trim();
  if (appId === '') throw new GitHubAppIdentityError('app_id_missing');
  if (!/^\d+$/.test(appId)) throw new GitHubAppIdentityError('app_id_invalid');
  const botUserId = VERIFIED_GITHUB_APP_BOT_USER_IDS[appType][appId];
  if (botUserId) return botUserId;

  const otherAppType: GitHubAppType = appType === 'lite' ? 'standard' : 'lite';
  if (VERIFIED_GITHUB_APP_BOT_USER_IDS[otherAppType][appId]) {
    throw new GitHubAppIdentityError('app_id_unknown');
  }

  const devBotUserId = getDevelopmentGitHubAppBotUserId(appType);
  if (devBotUserId) return devBotUserId;

  throw new GitHubAppIdentityError('app_id_unknown');
}
