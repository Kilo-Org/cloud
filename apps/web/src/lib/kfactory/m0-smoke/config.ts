import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  SmokeActorConfig,
  SmokeActorKey,
  SmokeConfig,
  SmokeEvidence,
  SmokeEvidenceValue,
  SmokeRequiredActorKey,
  SmokeTokenSource,
} from './types';

export class SmokeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmokeConfigError';
  }
}

const ACTOR_KEYS: SmokeActorKey[] = ['a', 'b', 'ungranted', 'superadmin'];
const REQUIRED_ACTORS: SmokeRequiredActorKey[] = ['a', 'b', 'ungranted'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const SKILL_VERSION_PATTERN = /Skill version:\s*`(kfactory-planning@(\d+))`/;

function envNameForActor(prefix: string, key: SmokeActorKey) {
  return `${prefix}_${key.toUpperCase()}`;
}

function readSecretValue(
  env: Record<string, string | undefined>,
  name: string
): { value: string; source: SmokeTokenSource } | null {
  const fileVar = `${name}_FILE`;
  const filePath = env[fileVar]?.trim();
  if (filePath) {
    if (!existsSync(filePath)) {
      throw new SmokeConfigError(`Unable to read ${fileVar}: file does not exist`);
    }
    try {
      const value = readFileSync(filePath, 'utf8').trim();
      if (!value) throw new SmokeConfigError(`${fileVar} is empty`);
      return { value, source: 'file' };
    } catch (error) {
      if (error instanceof SmokeConfigError) throw error;
      throw new SmokeConfigError(`Unable to read ${fileVar}`);
    }
  }
  const value = env[name]?.trim();
  if (value) return { value, source: 'env' };
  return null;
}

function validateUuid(value: string, variable: string) {
  if (!UUID_PATTERN.test(value)) {
    throw new SmokeConfigError(`${variable} must be a lowercase canonical UUID`);
  }
  return value;
}

export function sanitizeBaseUrlInput(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new SmokeConfigError('KFACTORY_M0_BASE_URL must be a valid URL');
  }
  if (parsed.username || parsed.password) {
    throw new SmokeConfigError('KFACTORY_M0_BASE_URL must not contain credentials');
  }
  const host = parsed.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new SmokeConfigError(
      'KFACTORY_M0_BASE_URL must use https (http is allowed only for loopback hosts)'
    );
  }
  if (parsed.search || parsed.hash) {
    throw new SmokeConfigError('KFACTORY_M0_BASE_URL must not contain query or fragment parts');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function resolveSkillFilePath(startDir: string = process.cwd()): string {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(dir, 'docs/kfactory-skills/kfactory-planning/SKILL.md');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new SmokeConfigError(
    'Unable to locate docs/kfactory-skills/kfactory-planning/SKILL.md from the current directory'
  );
}

export function readSkillVersion(startDir: string = process.cwd()): {
  version: string;
  number: number;
} {
  const text = readFileSync(resolveSkillFilePath(startDir), 'utf8');
  const match = SKILL_VERSION_PATTERN.exec(text);
  if (!match?.[1] || !match[2]) {
    throw new SmokeConfigError(
      'Published skill file does not state a kfactory-planning@<version> Skill version'
    );
  }
  return { version: match[1], number: Number(match[2]) };
}

export function loadSmokeConfig(
  env: Record<string, string | undefined> = process.env,
  options: { requireTokens?: boolean; cwd?: string } = {}
): SmokeConfig {
  const requireTokens = options.requireTokens ?? true;
  const baseUrl = sanitizeBaseUrlInput(env.KFACTORY_M0_BASE_URL?.trim() || 'https://app.kilo.ai');
  const organizationXId = validateUuid(
    env.KFACTORY_M0_ORG_X_ID?.trim() ?? '',
    'KFACTORY_M0_ORG_X_ID'
  );
  const organizationYId = validateUuid(
    env.KFACTORY_M0_ORG_Y_ID?.trim() ?? '',
    'KFACTORY_M0_ORG_Y_ID'
  );
  if (organizationXId === organizationYId) {
    throw new SmokeConfigError('KFACTORY_M0_ORG_X_ID and KFACTORY_M0_ORG_Y_ID must differ');
  }

  const actors = {} as Record<SmokeActorKey, SmokeActorConfig>;
  for (const key of ACTOR_KEYS) {
    const tokenName = envNameForActor('KFACTORY_M0_TOKEN', key);
    const storageFileVar = `${envNameForActor('KFACTORY_M0_STORAGE', key)}_FILE`;
    const storageStateFile = env[storageFileVar]?.trim() || null;
    if (storageStateFile && !existsSync(storageStateFile)) {
      throw new SmokeConfigError(`Unable to read ${storageFileVar}: file does not exist`);
    }
    const secret = readSecretValue(env, tokenName);
    if (secret) {
      if (!/^[\x21-\x7E]+$/.test(secret.value)) {
        throw new SmokeConfigError(
          `${tokenName} must not contain whitespace or control characters`
        );
      }
    }
    actors[key] = {
      key,
      token: secret?.value ?? null,
      tokenSource: secret?.source ?? null,
      storageStateFile,
    };
  }
  if (requireTokens) {
    const missing = REQUIRED_ACTORS.filter(key => !actors[key].token).map(key =>
      envNameForActor('KFACTORY_M0_TOKEN', key)
    );
    if (missing.length > 0) {
      throw new SmokeConfigError(`Missing required credentials: ${missing.join(', ')}`);
    }
  }

  const freshSecret = readSecretValue(env, 'KFACTORY_M0_TOKEN_A_FRESH');
  if (freshSecret && !/^[\x21-\x7E]+$/.test(freshSecret.value)) {
    throw new SmokeConfigError(
      'KFACTORY_M0_TOKEN_A_FRESH must not contain whitespace or control characters'
    );
  }
  const connectProfileIdRaw = env.KFACTORY_M0_CONNECT_PROFILE_ID?.trim();
  const connectProfileId = connectProfileIdRaw
    ? validateUuid(connectProfileIdRaw, 'KFACTORY_M0_CONNECT_PROFILE_ID')
    : null;

  const deploymentShaRaw = env.KFACTORY_M0_DEPLOYMENT_SHA?.trim();
  let deploymentSha: string | null = null;
  if (deploymentShaRaw) {
    if (!SHA_PATTERN.test(deploymentShaRaw)) {
      throw new SmokeConfigError('KFACTORY_M0_DEPLOYMENT_SHA must be a 7-40 character hex SHA');
    }
    deploymentSha = deploymentShaRaw.toLowerCase();
  }

  const schemaMigrationsRaw = env.KFACTORY_M0_SCHEMA_MIGRATIONS?.trim();
  let schemaMigrations: number | null = null;
  if (schemaMigrationsRaw) {
    const parsed = Number(schemaMigrationsRaw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) {
      throw new SmokeConfigError(
        'KFACTORY_M0_SCHEMA_MIGRATIONS must be an integer between 1 and 1000'
      );
    }
    schemaMigrations = parsed;
  }

  const skill = readSkillVersion(options.cwd);
  const reportDir = path.resolve(
    options.cwd ?? process.cwd(),
    env.KFACTORY_M0_REPORT_DIR?.trim() || 'test-results/kfactory-m0-smoke'
  );

  return {
    baseUrl,
    organizationXId,
    organizationYId,
    actors,
    freshActorTokenA: freshSecret?.value ?? null,
    connectProfileId,
    deploymentSha,
    schemaMigrations,
    skillVersion: skill.version,
    skillVersionNumber: skill.number,
    reportDir,
    localAiModel: env.KFACTORY_M0_LOCAL_AI_MODEL?.trim() || null,
    localAiCommand: env.KFACTORY_M0_LOCAL_AI_COMMAND?.trim() || 'kilo',
    maxRetries: 1,
  };
}

export function requireActorToken(
  config: SmokeConfig,
  key: SmokeRequiredActorKey
): { token: string; source: SmokeTokenSource } {
  const actor = config.actors[key];
  if (!actor.token) {
    throw new SmokeConfigError(
      `Missing required credential: ${envNameForActor('KFACTORY_M0_TOKEN', key)}`
    );
  }
  return { token: actor.token, source: actor.tokenSource ?? 'env' };
}

export type SmokeRedactor = (value: string) => string;

export function createRedactor(secrets: Array<string | null | undefined>): SmokeRedactor {
  const needles = [
    ...new Set(secrets.filter((value): value is string => !!value && value.length >= 6)),
  ].sort((left, right) => right.length - left.length);
  return (input: string) => {
    let output = input;
    for (const needle of needles) {
      output = output.split(needle).join('[redacted]');
    }
    output = output.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
    output = output.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@');
    output = output.replace(
      /([?&](?:token|access_token|refresh_token|key|api_key|secret|cookie|auth|code|signature|sig)=)[^&#\s]*/gi,
      '$1[redacted]'
    );
    output = output.replace(/(cookie|set-cookie)\s*:\s*[^\r\n]+/gi, '$1: [redacted]');
    return output;
  };
}

export function sanitizeEvidenceValue(
  value: SmokeEvidenceValue,
  redactor: SmokeRedactor
): SmokeEvidenceValue {
  if (typeof value === 'string') return redactor(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.map(item => sanitizeEvidenceValue(item, redactor));
  const sanitized: { [key: string]: SmokeEvidenceValue } = {};
  for (const [key, entry] of Object.entries(value)) {
    sanitized[redactor(key)] = sanitizeEvidenceValue(entry, redactor);
  }
  return sanitized;
}

export function sanitizeEvidence(evidence: SmokeEvidence, redactor: SmokeRedactor): SmokeEvidence {
  return sanitizeEvidenceValue(evidence, redactor) as SmokeEvidence;
}

export function reportHostForEvidence(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '[invalid url]';
  }
}
