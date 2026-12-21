import {
  ALL_SECRET_ENV_VARS,
  buildKiloClawGoogleTarballAad,
  INTERNAL_SENSITIVE_ENV_VARS,
  RETAINED_SENSITIVE_ENV_VARS,
} from '@kilocode/kiloclaw-secret-catalog';
import type { KiloClawEnv } from '../types';
import type {
  EncryptedEnvelope,
  EncryptedChannelTokens,
  GoogleCredentials,
  GoogleOAuthConnection,
  KiloExaSearchMode,
} from '../schemas/instance-config';
import { deriveGatewayToken } from '../auth/gateway-token';
import { hostnameLabelFromSandboxId, instanceUrl } from '../auth/hostname-label';
import {
  createKiloClawEnvelopeReader,
  decryptChannelTokens,
  KiloClawDecryptionKeyMissingError,
  mergeEnvVarsWithSecrets,
} from '../kms-envelope';
import { validateUserEnvVarName } from '../utils/env-encryption';

/**
 * User-provided configuration for building container environment variables.
 * Stored in the KiloClawInstance DO, passed to buildEnvVars at start time.
 */
export type UserConfig = {
  envVars?: Record<string, string>;
  encryptedSecrets?: Record<string, EncryptedEnvelope>;
  kilocodeApiKey?: string | null;
  kilocodeDefaultModel?: string | null;
  userTimezone?: string | null;
  userLocation?: string | null;
  kiloExaSearchMode?: KiloExaSearchMode | null;
  channels?: EncryptedChannelTokens;
  googleCredentials?: GoogleCredentials;
  googleOAuthConnection?: GoogleOAuthConnection | null;
  instanceFeatures?: string[];
  execSecurity?: string | null;
  execAsk?: string | null;
  botName?: string | null;
  botNature?: string | null;
  botVibe?: string | null;
  botEmoji?: string | null;
  /** Organization ID — injected as KILOCODE_ORGANIZATION_ID for org instances. */
  orgId?: string | null;
  customSecretMeta?: Record<string, { configPath?: string }> | null;
  /** Whether the builtin vector memory search is enabled. */
  vectorMemoryEnabled?: boolean;
  /** Embedding model ID for vector memory (e.g. "mistralai/mistral-embed-2312"). */
  vectorMemoryModel?: string | null;
  /** Whether background dreaming (memory consolidation) is enabled. */
  dreamingEnabled?: boolean;
};

/**
 * Maps instance feature flag names to container environment variables.
 * Each feature becomes a KILOCLAW_* env var set to "true" when enabled.
 */
export const FEATURE_TO_ENV_VAR: Record<string, string> = {
  'npm-global-prefix': 'KILOCLAW_NPM_GLOBAL_PREFIX',
  'pip-global-prefix': 'KILOCLAW_PIP_GLOBAL_PREFIX',
  'uv-global-prefix': 'KILOCLAW_UV_GLOBAL_PREFIX',
  'kilo-cli': 'KILOCLAW_KILO_CLI',
};

/**
 * Result of buildEnvVars: split into non-sensitive env vars and sensitive values
 * that will be encrypted before placement in config.env.
 */
export type EnvVarsBuild = {
  /** Non-sensitive vars — placed in config.env as-is. */
  env: Record<string, string>;
  /** Sensitive vars — encrypted and prefixed with KILOCLAW_ENC_ before config.env. */
  sensitive: Record<string, string>;
};

/**
 * Env var names that are always classified as sensitive.
 * Values for these keys go into the `sensitive` bucket.
 *
 * Derived from the secret catalog to automatically include all channel/secret env vars.
 */
const SENSITIVE_KEYS = new Set([
  'KILOCODE_API_KEY',
  'OPENCLAW_GATEWAY_TOKEN',
  ...ALL_SECRET_ENV_VARS,
  ...INTERNAL_SENSITIVE_ENV_VARS,
  ...RETAINED_SENSITIVE_ENV_VARS,
]);

/**
 * Build environment variables to pass to the OpenClaw container process.
 *
 * Layering order:
 * 1. Worker-level defaults
 * 2. User-provided plaintext env vars (override platform defaults)
 * 3. User-provided encrypted secrets (override env vars on conflict)
 * 4. Decrypted channel tokens (mapped to container env var names)
 * 5. Reserved system vars (cannot be overridden by any user config)
 * 6. Instance feature flags (cannot be overridden by any user config)
 *
 * Returns a split result: non-sensitive vars in `env`, sensitive vars in `sensitive`.
 * User-provided plaintext env vars go to `env` unless they match SENSITIVE_KEYS.
 * User-provided encrypted secrets always go to `sensitive`.
 *
 * @param env - Worker environment bindings
 * @param sandboxId - Per-user sandbox ID
 * @param gatewayTokenSecret - Secret for deriving per-sandbox gateway tokens
 * @param userConfig - User-provided env vars, encrypted secrets, and channel tokens
 * @returns Split env vars: `env` (plaintext) and `sensitive` (to be encrypted)
 */
export async function buildEnvVars(
  env: KiloClawEnv,
  sandboxId: string,
  gatewayTokenSecret: string,
  userConfig?: UserConfig
): Promise<EnvVarsBuild> {
  // Layer 1: Worker-level defaults (non-sensitive)
  const plainEnv: Record<string, string> = {};

  if (env.KILOCODE_API_BASE_URL) plainEnv.KILOCODE_API_BASE_URL = env.KILOCODE_API_BASE_URL;
  plainEnv.KILOCODE_FEATURE = 'kiloclaw';

  // Collect all sensitive values
  const sensitive: Record<string, string> = {};

  // Layer 2 + 3: User env vars merged with decrypted secrets.
  if (userConfig) {
    // Validate user-provided env var names. Invalid names are dropped with a
    // warning rather than throwing, so a stale reserved-prefix var stored before
    // the prefix was blocked doesn't prevent the instance from starting.
    const cleanedEnvVars = userConfig.envVars ? { ...userConfig.envVars } : undefined;
    const cleanedSecrets = userConfig.encryptedSecrets
      ? { ...userConfig.encryptedSecrets }
      : undefined;
    if (cleanedEnvVars) {
      for (const name of Object.keys(cleanedEnvVars)) {
        try {
          validateUserEnvVarName(name);
        } catch {
          console.warn(`Dropping invalid env var "${name}": uses reserved prefix`);
          delete cleanedEnvVars[name];
        }
      }
    }
    if (cleanedSecrets) {
      for (const name of Object.keys(cleanedSecrets)) {
        try {
          validateUserEnvVarName(name);
        } catch {
          console.warn(`Dropping invalid encrypted secret "${name}": uses reserved prefix`);
          delete cleanedSecrets[name];
        }
      }
    }

    const reader = createKiloClawEnvelopeReader(env);
    const userEnv = await mergeEnvVarsWithSecrets(
      sandboxId,
      cleanedEnvVars,
      cleanedSecrets,
      reader
    );

    // User-provided decrypted secrets are sensitive (they came from encrypted envelopes).
    // User-provided plaintext env vars: classify based on SENSITIVE_KEYS.
    for (const [key, value] of Object.entries(userEnv)) {
      if (SENSITIVE_KEYS.has(key)) {
        sensitive[key] = value;
      } else if (userConfig.encryptedSecrets?.[key]) {
        // Was an encrypted secret — treat as sensitive
        sensitive[key] = value;
      } else {
        plainEnv[key] = value;
      }
    }

    if (userConfig.kilocodeApiKey) {
      sensitive.KILOCODE_API_KEY = userConfig.kilocodeApiKey;
    }
    if (userConfig.kilocodeDefaultModel) {
      plainEnv.KILOCODE_DEFAULT_MODEL = userConfig.kilocodeDefaultModel;
    }
    if (userConfig.userTimezone) {
      plainEnv.KILOCLAW_USER_TIMEZONE = userConfig.userTimezone;
    }
    if (userConfig.userLocation) {
      sensitive.KILOCLAW_USER_LOCATION = userConfig.userLocation;
    }

    // Layer 4: Decrypt channel tokens and map to container env var names
    // A worker without the key material for these envelopes starts without channels.
    if (userConfig.channels) {
      try {
        // All channel tokens are sensitive
        Object.assign(
          sensitive,
          await decryptChannelTokens(sandboxId, userConfig.channels, reader)
        );
      } catch (err) {
        if (!(err instanceof KiloClawDecryptionKeyMissingError)) throw err;
        console.warn('Skipping channel tokens:', err.message);
      }
    }

    // Layer 4b: Decrypt Google credentials (gog config tarball) and pass as env var.
    // Wrapped in try/catch so corrupted credentials don't block container startup —
    // the machine starts without Google access instead of failing entirely.
    if (userConfig.googleCredentials) {
      try {
        const tarballBase64 = await reader.decrypt(
          userConfig.googleCredentials.gogConfigTarball,
          () => buildKiloClawGoogleTarballAad(sandboxId)
        );
        sensitive.KILOCLAW_GOG_CONFIG_TARBALL = tarballBase64;
        if (userConfig.googleCredentials.email) {
          plainEnv.KILOCLAW_GOOGLE_ACCOUNT_EMAIL = userConfig.googleCredentials.email;
        }
      } catch (err) {
        console.warn('Failed to decrypt Google credentials, starting without Google access:', err);
      }
    }
  }

  if (
    userConfig?.googleCredentials ||
    (userConfig?.googleOAuthConnection && userConfig.googleOAuthConnection.status === 'active')
  ) {
    plainEnv.KILOCLAW_GOOGLE_WORKSPACE_ENABLED = 'true';
  }

  // Org identity (non-sensitive, plaintext)
  if (userConfig?.orgId) {
    plainEnv.KILOCODE_ORGANIZATION_ID = userConfig.orgId;
  }

  // Worker-level passthrough (non-sensitive)
  if (env.TELEGRAM_DM_POLICY) plainEnv.TELEGRAM_DM_POLICY = env.TELEGRAM_DM_POLICY;
  if (env.DISCORD_DM_POLICY) plainEnv.DISCORD_DM_POLICY = env.DISCORD_DM_POLICY;

  // Control UI allowed origins. Starts from the worker-level shared list,
  // then appends a per-instance virtual host derived from the sandboxId.
  // Two label shapes, distinguishable by prefix:
  //   instance-keyed: `i-{32hex}`   (ki_{32hex} sandboxId)
  //   legacy:         `u-{body}`    (base32hex-encoded userId)
  // The host suffix + scheme are env-configurable (see `instanceUrl` in
  // `auth/hostname-label.ts`) so dev setups can use
  // `http://<label>.kiloclaw.localhost:8795` and production stays on
  // `https://<label>.kiloclaw.ai`. OpenClaw's origin check does exact-string
  // matching, so each hostname must be enumerated explicitly.
  const originEntries: string[] = [];
  if (env.OPENCLAW_ALLOWED_ORIGINS) {
    for (const raw of env.OPENCLAW_ALLOWED_ORIGINS.split(',')) {
      const trimmed = raw.trim();
      if (trimmed) originEntries.push(trimmed);
    }
  }
  const perInstanceLabel = hostnameLabelFromSandboxId(sandboxId);
  if (perInstanceLabel) {
    // buildEnvVars runs at machine provision/start time, which is outside
    // the normal request-middleware chain, so validateRequiredEnv has not
    // run. Guard explicitly: if the suffix/scheme aren't configured, log
    // and skip per-instance origin injection rather than aborting the
    // machine boot. The catch-all proxy refuses requests when the vars
    // are missing anyway, so the skipped origin wouldn't have been
    // reachable.
    try {
      const perInstanceOrigin = instanceUrl(perInstanceLabel, env);
      if (!originEntries.includes(perInstanceOrigin)) {
        originEntries.push(perInstanceOrigin);
      }
    } catch (err) {
      console.warn(
        '[buildEnvVars] Skipping per-instance origin injection — host config missing:',
        err instanceof Error ? err.message : err
      );
    }
  }
  if (originEntries.length > 0) {
    plainEnv.OPENCLAW_ALLOWED_ORIGINS = originEntries.join(',');
  }
  if (env.KILOCLAW_CHECKIN_URL) plainEnv.KILOCLAW_CHECKIN_URL = env.KILOCLAW_CHECKIN_URL;
  if (env.KILOCHAT_BASE_URL) plainEnv.KILOCHAT_BASE_URL = env.KILOCHAT_BASE_URL;
  plainEnv.REQUIRE_PROXY_TOKEN = env.REQUIRE_PROXY_TOKEN ?? 'false';

  // Layer 5: Reserved system vars (cannot be overridden by any user config)
  sensitive.OPENCLAW_GATEWAY_TOKEN = await deriveGatewayToken(sandboxId, gatewayTokenSecret);
  plainEnv.KILOCLAW_SANDBOX_ID = sandboxId;
  plainEnv.AUTO_APPROVE_DEVICES = 'true';
  if (userConfig?.kiloExaSearchMode != null) {
    plainEnv.KILO_EXA_SEARCH_MODE = userConfig.kiloExaSearchMode;
  }

  // User-selected exec permissions preset (non-sensitive, survives restarts).
  if (userConfig?.execSecurity) plainEnv.KILOCLAW_EXEC_SECURITY = userConfig.execSecurity;
  if (userConfig?.execAsk) plainEnv.KILOCLAW_EXEC_ASK = userConfig.execAsk;

  if (userConfig?.botName) plainEnv.KILOCLAW_BOT_NAME = userConfig.botName;
  if (userConfig?.botNature) plainEnv.KILOCLAW_BOT_NATURE = userConfig.botNature;
  if (userConfig?.botVibe) plainEnv.KILOCLAW_BOT_VIBE = userConfig.botVibe;
  if (userConfig?.botEmoji) plainEnv.KILOCLAW_BOT_EMOJI = userConfig.botEmoji;

  // Instance feature flags → env vars (non-sensitive, not user-overridable).
  // Applied after user env vars so users cannot suppress features via envVars config.
  if (userConfig?.instanceFeatures) {
    for (const feature of userConfig.instanceFeatures) {
      const envVar = FEATURE_TO_ENV_VAR[feature];
      if (envVar) plainEnv[envVar] = 'true';
    }
  }

  // Vector memory configuration (non-sensitive, plaintext).
  if (userConfig?.vectorMemoryEnabled) {
    plainEnv.KILOCLAW_VECTOR_MEMORY_ENABLED = 'true';
  }
  if (userConfig?.vectorMemoryModel) {
    plainEnv.KILOCLAW_VECTOR_MEMORY_MODEL = userConfig.vectorMemoryModel;
  }

  // Dreaming configuration (non-sensitive, plaintext).
  if (userConfig?.dreamingEnabled) {
    plainEnv.KILOCLAW_DREAMING_ENABLED = 'true';
  }

  // Custom secret config path mapping — tells the controller which env vars
  // to patch into openclaw.json at specific JSON paths.
  if (userConfig?.customSecretMeta) {
    const pathMap: Record<string, string> = {};
    for (const [envVar, meta] of Object.entries(userConfig.customSecretMeta)) {
      if (meta.configPath) pathMap[envVar] = meta.configPath;
    }
    if (Object.keys(pathMap).length > 0) {
      plainEnv.KILOCLAW_SECRET_CONFIG_PATHS = JSON.stringify(pathMap);
    }
  }

  return { env: plainEnv, sensitive };
}
