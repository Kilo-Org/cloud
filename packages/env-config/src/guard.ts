import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { EnvName, RepoVisibility } from './schema';
import type { CatalogEntry, LoadedManifest, ResolvedTargetVar } from './load';

export type SecretGuardViolationKind =
  | 'sts_policy_secret'
  | 'forbidden_secret_key_name'
  | 'ambiguous_secret_key_name'
  | 'forbidden_public_repo_key'
  | 'secret_value_pattern';

export type SecretGuardViolation = {
  kind: SecretGuardViolationKind;
  target: string;
  env: EnvName | 'catalog';
  key: string;
  sourceFile: string;
  message: string;
};

/**
 * Key suffixes reserved for secrets, even with a public prefix such as `NEXT_PUBLIC_`.
 * The legacy BYOC signing variable is accepted only with an annotated KMS key ARN.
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

const PROXY_KMS_KEY_ARN =
  /^arn:aws:kms:us-east-1:\d{12}:key\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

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

/** Exact normalized hostnames permitted to hold synthetic credentials in `dev` only. */
const ALLOWED_DEV_DB_HOSTS: Record<string, true> = {
  localhost: true,
  '127.0.0.1': true,
  '[::1]': true,
  '::1': true,
  postgres: true,
  redis: true,
};

type ValuePattern = {
  label: string;
  regex: RegExp;
};

// Mirrors PROVIDER_TOKEN_PATTERN_SOURCES from @kilocode/app-shared/credential-keys
// verbatim, because this package is installed and packed standalone without
// packages/app-shared. Keep the sources in sync; guard.test.ts enforces parity.
export const SECRET_VALUE_PATTERNS: readonly ValuePattern[] = [
  { label: 'PEM private key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'Stripe live/test secret key', regex: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/ },
  { label: 'Stripe webhook secret', regex: /\bwhsec_[A-Za-z0-9+/=]{16,}/ },
  { label: 'GitHub token', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { label: 'GitHub fine-grained PAT', regex: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { label: 'Slack token', regex: /\bxox[a-z]-[A-Za-z0-9-]{10,}/ },
  { label: 'Slack app token', regex: /\bxapp-[0-9]+-[A-Za-z0-9-]{16,}\b/ },
  {
    label: 'AWS access key id',
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|APKA|AROA)[A-Z0-9]{16}\b/,
  },
  { label: 'SendGrid API key', regex: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/ },
  { label: 'Sentry auth token', regex: /\bsntrys_[A-Za-z0-9_=+/.-]{20,}\b/ },
  { label: 'Sentry user token', regex: /\bsntryu_[A-Fa-f0-9]{64}\b/ },
  { label: 'Stytch secret', regex: /\bsecret-(?:live|test)-[A-Za-z0-9_-]{20,}\b/ },
  { label: 'OpenAI / Anthropic API key', regex: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { label: 'GitLab personal access token', regex: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { label: 'Google OAuth token', regex: /\bya29\.[A-Za-z0-9_-]{20,}/ },
  { label: 'Google API key', regex: /\bAIza[A-Za-z0-9_-]{30,}/ },
  { label: 'Google authorization key', regex: /\bAQ\.[A-Za-z0-9_-]{20,}/ },
  { label: 'npm access token', regex: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { label: 'JWT bearer token', regex: /\beyJ(?:[A-Za-z0-9_]|-(?!eyJ))+(?:\.[A-Za-z0-9_-]*){2,4}/ },
  {
    label: 'Slack incoming webhook URL',
    regex: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{15,}/,
  },
];

const DB_URI_SCHEME_PREFIX =
  /\b(?:postgres|postgresql|mysql|redis|rediss|mongodb|mongodb\+srv|amqp|amqps):\/\//gi;

// Mirrors STS_POLICY_SECRET_FIELDS and STS_POLICY_ENV_GRANT_SECRET_FIELDS from
// @kilocode/sts-contracts verbatim, because this package is installed and packed standalone
// without packages/sts-contracts. Keep the fields in sync; guard.test.ts enforces parity.
export const StsEnvironmentGrantSubsetSchema = z.object({
  secrets: z.array(z.string()).optional(),
  localOnlySecrets: z.array(z.string()).optional(),
  aliases: z.record(z.string(), z.string()).optional(),
});

export const StsPolicySubsetSchema = z.object({
  secrets: z.array(z.string()).optional(),
  localOnlySecrets: z.array(z.string()).optional(),
  environmentGrants: z.record(z.string(), StsEnvironmentGrantSubsetSchema).optional(),
});

/**
 * Extracts every declared secret name (including `localOnlySecrets` and `aliases`) from an STS
 * policy directory (`services/sts/policy/`). Fails closed when `requireDirectory` is true and
 * the directory is missing or any policy file cannot be parsed.
 */
export function loadStsSecretNames(
  stsPolicyDir: string,
  options: { requireDirectory?: boolean } = {}
): Set<string> {
  const secretNames = new Set<string>();
  if (!fs.existsSync(stsPolicyDir)) {
    if (options.requireDirectory) {
      throw new Error(`STS policy directory does not exist: ${stsPolicyDir}`);
    }
    return secretNames;
  }

  const entries = fs.readdirSync(stsPolicyDir, { withFileTypes: true });
  let loadedPolicyFiles = 0;
  for (const entry of entries) {
    if (!entry.isFile() || (!entry.name.endsWith('.yaml') && !entry.name.endsWith('.yml'))) {
      continue;
    }
    loadedPolicyFiles++;
    const filePath = path.join(stsPolicyDir, entry.name);
    let raw: unknown;
    try {
      raw = parseYaml(fs.readFileSync(filePath, 'utf8'));
    } catch {
      throw new Error(`Failed to parse STS policy file '${entry.name}' during secret cross-check`);
    }
    const parsed = StsPolicySubsetSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(
        `Unexpected STS policy structure in '${entry.name}' during secret cross-check`
      );
    }
    for (const secret of parsed.data.secrets ?? []) secretNames.add(secret);
    for (const secret of parsed.data.localOnlySecrets ?? []) secretNames.add(secret);
    for (const grant of Object.values(parsed.data.environmentGrants ?? {})) {
      for (const secret of grant.secrets ?? []) secretNames.add(secret);
      for (const secret of grant.localOnlySecrets ?? []) secretNames.add(secret);
      for (const [aliasName, sourceName] of Object.entries(grant.aliases ?? {})) {
        secretNames.add(aliasName);
        secretNames.add(sourceName);
      }
    }
  }
  if (options.requireDirectory && loadedPolicyFiles === 0) {
    throw new Error(`No STS policy YAML files found in required directory: ${stsPolicyDir}`);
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

/**
 * Fail-closed database/cache credential URI detector.
 *
 * For every database/cache URI scheme (`postgres://`, `redis://`, etc.):
 * - Any `@` appearing before the first `/`, `?`, or `#` is treated as embedded credentials
 *   regardless of quotes, backticks, spaces, tabs, or newlines.
 * - Any query parameter named `password`, `pwd`, `passfile`, or `sslpassword` (literal or
 *   percent-encoded) anywhere in the remaining text fails closed before any dev-host exception.
 * - Only cleanly parsed `dev` loopback/local URLs (`localhost`, `127.0.0.1`, `[::1]`, `::1`,
 *   `postgres`, `redis`) with no trailing `@` and no password query parameter are permitted.
 * - Descriptions mentioning a credential-free DB URL alongside a contact email can terminate the
 *   URL with `/` (e.g. `redis://localhost:6379/`).
 */
function hasForbiddenDatabaseCredentialUri(value: string, allowDevLoopback: boolean): boolean {
  DB_URI_SCHEME_PREFIX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DB_URI_SCHEME_PREFIX.exec(value)) !== null) {
    const tail = value.slice(match.index);
    const afterScheme = tail.slice(match[0].length);
    const firstDelim = afterScheme.search(/[/?#]/);
    const rawAuthority = firstDelim === -1 ? afterScheme : afterScheme.slice(0, firstDelim);

    const tokenEnd = tail.search(/[\s"'`<>]/);
    const candidate = tokenEnd === -1 ? tail : tail.slice(0, tokenEnd);

    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return true;
    }

    const candidateAuthorityLen = Math.min(
      rawAuthority.length,
      Math.max(0, candidate.length - match[0].length)
    );
    const truncatedRemainder = rawAuthority.slice(candidateAuthorityLen);
    if (truncatedRemainder.includes('@')) {
      return true;
    }

    // Fail-closed scan of all query substrings after this DB scheme (both raw and decoded via
    // URLSearchParams, splitting on `#` segments) so quotes, backticks, spaces, or newlines
    // cannot hide `?password=` / `&%70assword=` parameters in values or published descriptions.
    const rawQueryIdx = tail.indexOf('?');
    if (rawQueryIdx !== -1) {
      const rawQuery = tail.slice(rawQueryIdx + 1);
      if (/(?:^|[?&;\s"'`<>])(?:password|pwd|passfile|sslpassword)\s*=/i.test(rawQuery)) {
        return true;
      }
      for (const segment of rawQuery.split(/[?#]/)) {
        for (const paramKey of new URLSearchParams(segment).keys()) {
          const lowerKey = paramKey.trim().toLowerCase();
          if (
            lowerKey === 'password' ||
            lowerKey === 'pwd' ||
            lowerKey === 'passfile' ||
            lowerKey === 'sslpassword'
          ) {
            return true;
          }
        }
      }
    }

    const hasCreds = parsed.username !== '' || parsed.password !== '';
    if (!hasCreds) continue;
    const host = parsed.hostname.toLowerCase();
    if (allowDevLoopback && Object.hasOwn(ALLOWED_DEV_DB_HOSTS, host)) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Refuses a key or target ID that is itself a credential. The violation names no identifier,
 * because violations are printed, so the caller must run no other check on the same item.
 */
function checkIdentifiers(
  identifiers: readonly string[],
  env: EnvName | 'catalog',
  sourceFile: string,
  violations: SecretGuardViolation[]
): boolean {
  const isCredential = identifiers.some(
    identifier =>
      SECRET_VALUE_PATTERNS.some(pattern => pattern.regex.test(identifier)) ||
      hasForbiddenDatabaseCredentialUri(identifier, false)
  );
  if (!isCredential) return true;
  violations.push({
    kind: 'secret_value_pattern',
    target: '[redacted identifier]',
    env,
    key: '[redacted identifier]',
    sourceFile,
    message: 'A variable key or target ID matches a forbidden secret pattern',
  });
  return false;
}

function checkValueContent(
  targetId: string,
  env: EnvName | 'catalog',
  key: string,
  sourceFile: string,
  value: string,
  allowDevLoopback: boolean,
  violations: SecretGuardViolation[]
): void {
  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.regex.test(value)) {
      violations.push({
        kind: 'secret_value_pattern',
        target: targetId,
        env,
        key,
        sourceFile,
        message: `Value for '${key}' matches forbidden secret pattern (${pattern.label})`,
      });
    }
  }
  if (hasForbiddenDatabaseCredentialUri(value, allowDevLoopback)) {
    violations.push({
      kind: 'secret_value_pattern',
      target: targetId,
      env,
      key,
      sourceFile,
      message: `Value for '${key}' contains a credential-bearing database/cache URI`,
    });
  }
}

function checkKeyName(
  targetId: string,
  env: EnvName | 'catalog',
  displayKey: string,
  namesToCheck: readonly string[],
  sourceFile: string,
  allowPublicName: string | undefined,
  productionValue: string | undefined,
  visibility: RepoVisibility,
  stsSecretNames: ReadonlySet<string>,
  violations: SecretGuardViolation[]
): void {
  for (const name of namesToCheck) {
    if (stsSecretNames.has(name)) {
      violations.push({
        kind: 'sts_policy_secret',
        target: targetId,
        env,
        key: displayKey,
        sourceFile,
        message: `Key '${name}' is registered as a secret in STS policy; secrets must live in Infisical/STS, never in the non-secret manifest`,
      });
      return;
    }

    if (visibility === 'public' && Object.hasOwn(PUBLIC_REPO_FORBIDDEN_KEYS, name)) {
      violations.push({
        kind: 'forbidden_public_repo_key',
        target: targetId,
        env,
        key: displayKey,
        sourceFile,
        message: `Key '${name}' holds confidential data (such as staff IP CIDRs) and must not be committed to a public repo manifest`,
      });
      return;
    }

    const isProxySigningKeyArn =
      name === 'PROXY_SIGNING_KEY' &&
      allowPublicName !== undefined &&
      productionValue !== undefined &&
      PROXY_KMS_KEY_ARN.test(productionValue);
    // Check hard secret suffixes before public prefixes (e.g. NEXT_PUBLIC_FOO_SECRET is refused).
    if (!isProxySigningKeyArn && !KNOWN_PUBLIC_KEY_SUFFIXES.some(suffix => name.endsWith(suffix))) {
      const hardMatch = HARD_SECRET_KEY_SUFFIXES.find(suffix => name.endsWith(suffix));
      if (hardMatch !== undefined) {
        violations.push({
          kind: 'forbidden_secret_key_name',
          target: targetId,
          env,
          key: displayKey,
          sourceFile,
          message: `Key '${name}' ends with '${hardMatch}', which is reserved for secrets in Infisical/STS`,
        });
        return;
      }
    }

    if (!isKnownPublicKeyName(name)) {
      const ambiguousMatch = AMBIGUOUS_KEY_SUFFIXES.find(suffix => name.endsWith(suffix));
      if (ambiguousMatch !== undefined && allowPublicName === undefined) {
        violations.push({
          kind: 'ambiguous_secret_key_name',
          target: targetId,
          env,
          key: displayKey,
          sourceFile,
          message: `Key '${name}' ends with '${ambiguousMatch}'; if it is genuinely a public identifier, document why in \`allowPublicName\``,
        });
      }
    }
  }
}

function collectDecodedJsonStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectDecodedJsonStrings(item, out);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      out.push(key);
      collectDecodedJsonStrings(nested, out);
    }
  }
}

function checkDecodedJsonValue(
  targetId: string,
  env: EnvName | 'catalog',
  key: string,
  sourceFile: string,
  rawJson: string,
  isDev: boolean,
  violations: SecretGuardViolation[]
): void {
  let parsed: unknown;
  let parsedOk = false;
  try {
    parsed = JSON.parse(rawJson);
    parsedOk = true;
  } catch {
    parsedOk = false;
  }
  if (!parsedOk) return;
  const decodedStrings: string[] = [];
  collectDecodedJsonStrings(parsed, decodedStrings);
  for (const decoded of decodedStrings) {
    checkValueContent(targetId, env, key, sourceFile, decoded, isDev, violations);
  }
}

function checkResolvedVar(
  targetId: string,
  env: EnvName,
  item: ResolvedTargetVar,
  visibility: RepoVisibility,
  stsSecretNames: ReadonlySet<string>,
  violations: SecretGuardViolation[]
): void {
  const keysToCheck = item.key === item.canonicalKey ? [item.key] : [item.key, item.canonicalKey];
  if (!checkIdentifiers([targetId, ...keysToCheck], env, item.sourceFile, violations)) return;
  checkKeyName(
    targetId,
    env,
    item.key,
    keysToCheck,
    item.sourceFile,
    item.allowPublicName,
    env === 'production' && !item.json ? item.value : undefined,
    visibility,
    stsSecretNames,
    violations
  );
  checkValueContent(
    targetId,
    env,
    item.key,
    item.sourceFile,
    item.value,
    env === 'dev',
    violations
  );
  if (item.json) {
    checkDecodedJsonValue(
      targetId,
      env,
      item.key,
      item.sourceFile,
      item.value,
      env === 'dev',
      violations
    );
  }
}

function checkCatalogEntry(
  entry: CatalogEntry,
  visibility: RepoVisibility,
  stsSecretNames: ReadonlySet<string>,
  violations: SecretGuardViolation[]
): void {
  const allKeys = new Set<string>([entry.canonicalKey]);
  for (const binding of entry.bindings) {
    allKeys.add(binding.key);
  }
  if (!checkIdentifiers([...allKeys], 'catalog', entry.sourceFile, violations)) return;

  // Screen the human-readable description too because docs.ts renders it.
  checkValueContent(
    'catalog',
    'catalog',
    entry.canonicalKey,
    entry.sourceFile,
    entry.description,
    false,
    violations
  );

  checkKeyName(
    'catalog',
    'catalog',
    entry.canonicalKey,
    [...allKeys],
    entry.sourceFile,
    entry.allowPublicName,
    entry.dev === undefined && !entry.json ? entry.production : undefined,
    visibility,
    stsSecretNames,
    violations
  );

  if (entry.dev !== undefined) {
    checkValueContent(
      'catalog',
      'dev',
      entry.canonicalKey,
      entry.sourceFile,
      entry.dev,
      true,
      violations
    );
    if (entry.json) {
      checkDecodedJsonValue(
        'catalog',
        'dev',
        entry.canonicalKey,
        entry.sourceFile,
        entry.dev,
        true,
        violations
      );
    }
  }
  if (entry.production !== undefined) {
    checkValueContent(
      'catalog',
      'production',
      entry.canonicalKey,
      entry.sourceFile,
      entry.production,
      false,
      violations
    );
    if (entry.json) {
      checkDecodedJsonValue(
        'catalog',
        'production',
        entry.canonicalKey,
        entry.sourceFile,
        entry.production,
        false,
        violations
      );
    }
  }
}

export type SecretGuardOptions = {
  stsSecretNames?: ReadonlySet<string>;
  /**
   * Caller-enforced repository visibility. A manifest can tighten `private` -> `public`,
   * never relax a caller-enforced `public` visibility to `private`.
   */
  enforcedVisibility?: RepoVisibility;
};

/**
 * Inspects every canonical catalog entry (including values excluded by `only:` and descriptions)
 * and every resolved target variable for leaked secrets or confidential data.
 */
export function runSecretGuard(
  manifest: LoadedManifest,
  options: SecretGuardOptions = {}
): SecretGuardViolation[] {
  const stsSecretNames = options.stsSecretNames ?? new Set<string>();
  // Fail closed as public unless the trusted caller explicitly selects private; a manifest can
  // only tighten private -> public, never relax public -> private.
  const callerVisibility: RepoVisibility = options.enforcedVisibility ?? 'public';
  const effectiveVisibility: RepoVisibility =
    callerVisibility === 'public' || manifest.visibility === 'public' ? 'public' : 'private';

  const violations: SecretGuardViolation[] = [];
  const seen = new Set<string>();
  const pushUnique = (v: SecretGuardViolation): void => {
    const dedupeKey = `${v.kind}|${v.sourceFile}|${v.key}|${v.message}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    violations.push(v);
  };

  for (const entry of manifest.catalog) {
    const entryViolations: SecretGuardViolation[] = [];
    checkCatalogEntry(entry, effectiveVisibility, stsSecretNames, entryViolations);
    for (const v of entryViolations) pushUnique(v);
  }

  for (const target of manifest.targets.values()) {
    for (const item of target.dev.values()) {
      const targetViolations: SecretGuardViolation[] = [];
      checkResolvedVar(
        target.id,
        'dev',
        item,
        effectiveVisibility,
        stsSecretNames,
        targetViolations
      );
      for (const v of targetViolations) pushUnique(v);
    }
    for (const item of target.production.values()) {
      const targetViolations: SecretGuardViolation[] = [];
      checkResolvedVar(
        target.id,
        'production',
        item,
        effectiveVisibility,
        stsSecretNames,
        targetViolations
      );
      for (const v of targetViolations) pushUnique(v);
    }
  }

  return violations;
}
