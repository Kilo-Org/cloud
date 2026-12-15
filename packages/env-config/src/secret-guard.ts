import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { EnvName } from './schema';
import type { LoadedManifest, ResolvedTargetVar } from './load';

export type SecretGuardViolationKind =
  | 'sts_policy_secret'
  | 'forbidden_secret_key_name'
  | 'ambiguous_secret_key_name'
  | 'forbidden_public_repo_key'
  | 'secret_value_pattern';

export type SecretGuardViolation = {
  kind: SecretGuardViolationKind;
  target: string;
  env: EnvName;
  key: string;
  sourceFile: string;
  message: string;
};

/**
 * Key suffixes that ALWAYS signify a secret and can never appear in the non-secret manifest.
 * Public suffixes (`_PUBLIC_KEY`, `_KEY_ID`, `_SITE_KEY`, `_TOKEN_AUDIENCE`, etc.) are checked first.
 */
const HARD_SECRET_KEY_SUFFIXES = [
  '_SECRET',
  '_SECRET_KEY',
  '_PRIVATE_KEY',
  '_PASSWORD',
  '_PASSWD',
  '_SIGNING_KEY',
  '_SIGNING_KEYS',
  '_ENCRYPTION_KEY',
  '_ENCRYPTION_KEY_V2',
  '_WEBHOOK_SECRET',
  '_HMAC_KEY',
  '_PEPPER',
  '_AUTH_TOKEN',
  '_BOT_TOKEN',
  '_ACCESS_TOKEN',
  '_REFRESH_TOKEN',
  '_PERSONAL_API_KEY',
  '_SECRET_ACCESS_KEY',
  '_CLIENT_SECRET',
] as const;

/** Key suffixes that are often secrets, unless explicitly public (`NEXT_PUBLIC_*`, `allowPublicName`, etc.). */
const AMBIGUOUS_KEY_SUFFIXES = ['_API_KEY', '_TOKEN', '_CREDENTIAL', '_CREDENTIALS'] as const;

const KNOWN_PUBLIC_KEY_PREFIXES = ['NEXT_PUBLIC_', 'EXPO_PUBLIC_', 'VITE_'] as const;

const KNOWN_PUBLIC_KEY_SUFFIXES = [
  '_PUBLIC_KEY',
  '_PUBLIC_TOKEN',
  '_KEY_ID',
  '_SITE_KEY',
  '_TOKEN_AUDIENCE',
  '_TOKEN_ENDPOINT',
  '_TOKEN_POLICIES',
  '_TOKENS_ENABLED',
  '_TOKEN_SOURCE',
  '_ACCESS_KEY_ID',
] as const;

/** Keys that are operationally private in public repositories (e.g. staff VPN/office IP allowlists). */
const PUBLIC_REPO_FORBIDDEN_KEYS: Record<string, true> = {
  ADMIN_ALLOWED_NETWORKS: true,
};

type ValuePattern = {
  label: string;
  regex: RegExp;
};

const SECRET_VALUE_PATTERNS: readonly ValuePattern[] = [
  { label: 'PEM private key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'Stripe live/test secret key', regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { label: 'Stripe webhook secret', regex: /\bwhsec_[A-Za-z0-9]{16,}\b/ },
  { label: 'GitHub token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'GitHub fine-grained PAT', regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: 'Slack token', regex: /\bxox(?:b|p|a|r|s)-[A-Za-z0-9-]{16,}\b/ },
  { label: 'Slack app token', regex: /\bxapp-[0-9]+-[A-Za-z0-9-]{16,}\b/ },
  { label: 'AWS access key id', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: 'SendGrid API key', regex: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/ },
  { label: 'Sentry auth token', regex: /\bsntrys_[A-Za-z0-9_=+/.-]{20,}\b/ },
  { label: 'Stytch secret', regex: /\bsecret-(?:live|test)-[A-Za-z0-9_-]{20,}\b/ },
  { label: 'OpenAI / Anthropic API key', regex: /\bsk-(?:proj-|ant-)[A-Za-z0-9_-]{20,}\b/ },
  {
    label: 'JWT bearer token',
    regex: /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    label: 'Slack incoming webhook URL',
    regex: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{15,}/,
  },
  {
    label: 'non-local database/cache connection string with credentials',
    regex:
      /\b(?:postgres|postgresql|mysql|redis|rediss|mongodb|mongodb\+srv|amqp|amqps):\/\/[^/\s:@]+:[^/\s@]+@(?!localhost\b|127\.0\.0\.1\b|\[::1\]|postgres\b|redis\b)/i,
  },
];

const StsPolicySubsetSchema = z.object({
  secrets: z.array(z.string()).optional(),
  environmentGrants: z
    .record(
      z.string(),
      z.object({
        secrets: z.array(z.string()).optional(),
      })
    )
    .optional(),
});

/**
 * Extracts every declared secret name from an STS policy directory (`services/sts/policy/`).
 */
export function loadStsSecretNames(stsPolicyDir: string): Set<string> {
  const secretNames = new Set<string>();
  if (!fs.existsSync(stsPolicyDir)) return secretNames;

  const entries = fs.readdirSync(stsPolicyDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || (!entry.name.endsWith('.yaml') && !entry.name.endsWith('.yml'))) {
      continue;
    }
    const raw: unknown = parseYaml(fs.readFileSync(path.join(stsPolicyDir, entry.name), 'utf8'));
    const parsed = StsPolicySubsetSchema.safeParse(raw);
    if (!parsed.success) continue;
    for (const secret of parsed.data.secrets ?? []) {
      secretNames.add(secret);
    }
    for (const grant of Object.values(parsed.data.environmentGrants ?? {})) {
      for (const secret of grant.secrets ?? []) {
        secretNames.add(secret);
      }
    }
  }
  return secretNames;
}

function isKnownPublicKeyName(key: string): boolean {
  if (KNOWN_PUBLIC_KEY_PREFIXES.some(prefix => key.startsWith(prefix))) {
    return true;
  }
  if (KNOWN_PUBLIC_KEY_SUFFIXES.some(suffix => key.endsWith(suffix))) {
    return true;
  }
  return false;
}

function checkResolvedVar(
  targetId: string,
  env: EnvName,
  item: ResolvedTargetVar,
  visibility: LoadedManifest['visibility'],
  stsSecretNames: ReadonlySet<string>,
  violations: SecretGuardViolation[]
): void {
  const keysToCheck = item.key === item.canonicalKey ? [item.key] : [item.key, item.canonicalKey];

  for (const name of keysToCheck) {
    if (stsSecretNames.has(name)) {
      violations.push({
        kind: 'sts_policy_secret',
        target: targetId,
        env,
        key: item.key,
        sourceFile: item.sourceFile,
        message: `Key '${name}' is registered as a secret in STS policy; secrets must live in Infisical/STS, never in the non-secret manifest`,
      });
      return;
    }

    if (visibility === 'public' && Object.hasOwn(PUBLIC_REPO_FORBIDDEN_KEYS, name)) {
      violations.push({
        kind: 'forbidden_public_repo_key',
        target: targetId,
        env,
        key: item.key,
        sourceFile: item.sourceFile,
        message: `Key '${name}' holds confidential data (such as staff IP CIDRs) and must not be committed to a public repo manifest`,
      });
      return;
    }

    if (!isKnownPublicKeyName(name)) {
      const hardMatch = HARD_SECRET_KEY_SUFFIXES.find(suffix => name.endsWith(suffix));
      if (hardMatch !== undefined) {
        violations.push({
          kind: 'forbidden_secret_key_name',
          target: targetId,
          env,
          key: item.key,
          sourceFile: item.sourceFile,
          message: `Key '${name}' ends with '${hardMatch}', which is reserved for secrets in Infisical/STS`,
        });
        return;
      }

      const ambiguousMatch = AMBIGUOUS_KEY_SUFFIXES.find(suffix => name.endsWith(suffix));
      if (ambiguousMatch !== undefined && item.allowPublicName === undefined) {
        violations.push({
          kind: 'ambiguous_secret_key_name',
          target: targetId,
          env,
          key: item.key,
          sourceFile: item.sourceFile,
          message: `Key '${name}' ends with '${ambiguousMatch}'; if it is genuinely a public identifier, document why in \`allowPublicName\``,
        });
      }
    }
  }

  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.regex.test(item.value)) {
      violations.push({
        kind: 'secret_value_pattern',
        target: targetId,
        env,
        key: item.key,
        sourceFile: item.sourceFile,
        message: `Value for '${item.key}' matches forbidden secret pattern (${pattern.label})`,
      });
    }
  }
}

export type SecretGuardOptions = {
  stsSecretNames?: ReadonlySet<string>;
};

/**
 * Inspects every resolved variable in a loaded manifest for leaked secrets or confidential data.
 */
export function runSecretGuard(
  manifest: LoadedManifest,
  options: SecretGuardOptions = {}
): SecretGuardViolation[] {
  const stsSecretNames = options.stsSecretNames ?? new Set<string>();
  const violations: SecretGuardViolation[] = [];

  for (const target of manifest.targets.values()) {
    for (const item of target.dev.values()) {
      checkResolvedVar(target.id, 'dev', item, manifest.visibility, stsSecretNames, violations);
    }
    for (const item of target.production.values()) {
      checkResolvedVar(
        target.id,
        'production',
        item,
        manifest.visibility,
        stsSecretNames,
        violations
      );
    }
  }

  return violations;
}
