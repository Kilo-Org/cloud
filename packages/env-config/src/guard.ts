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
 * Key suffixes that ALWAYS signify a secret and can never appear in the non-secret manifest,
 * even when combined with a public prefix such as `NEXT_PUBLIC_`.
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
];

const DB_URI_SCHEME_PREFIX =
  /\b(?:postgres|postgresql|mysql|redis|rediss|mongodb|mongodb\+srv|amqp|amqps):\/\//gi;

const StsPolicySubsetSchema = z.object({
  secrets: z.array(z.string()).optional(),
  localOnlySecrets: z.array(z.string()).optional(),
  environmentGrants: z
    .record(
      z.string(),
      z.object({
        secrets: z.array(z.string()).optional(),
        localOnlySecrets: z.array(z.string()).optional(),
        aliases: z.record(z.string(), z.string()).optional(),
      })
    )
    .optional(),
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
 * Returns the content bounds `[start, end)` of the CommonMark inline code span enclosing `offset`,
 * or `null` if `offset` lies outside any closed code span.
 */
function findEnclosingCodeSpan(
  text: string,
  offset: number
): { start: number; end: number } | null {
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      i++;
      continue;
    }
    let runLen = 0;
    while (i + runLen < text.length && text[i + runLen] === '`') {
      runLen++;
    }
    const contentStart = i + runLen;
    let j = contentStart;
    let closingStart = -1;
    while (j < text.length) {
      if (text[j] !== '`') {
        j++;
        continue;
      }
      let closeLen = 0;
      while (j + closeLen < text.length && text[j + closeLen] === '`') {
        closeLen++;
      }
      if (closeLen === runLen) {
        closingStart = j;
        break;
      }
      j += closeLen;
    }
    if (closingStart === -1) {
      i = contentStart;
      continue;
    }
    if (offset >= contentStart && offset < closingStart) {
      return { start: contentStart, end: closingStart };
    }
    i = closingStart + runLen;
  }
  return null;
}

/**
 * Fail-closed database/cache credential URI detector.
 *
 * For every database/cache URI scheme (`postgres://`, `redis://`, etc.), any `@` appearing before
 * the first path/query/fragment delimiter (`/`, `?`, `#`) is treated as embedded credentials
 * regardless of embedded quotes, backticks, spaces, tabs, or newlines. Only cleanly parsed `dev`
 * loopback/local URLs (`localhost`, `127.0.0.1`, `[::1]`, `::1`, `postgres`, `redis`) with no trailing `@`
 * after the URL token are permitted. Descriptions that mention both a credential-free DB URL and
 * a contact email can terminate the URL with `/` (e.g. `redis://localhost:6379/`).
 */
function hasForbiddenDatabaseCredentialUri(
  value: string,
  allowDevLoopback: boolean,
  isProse: boolean
): boolean {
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

    // Reject database connection URIs carrying password query parameters (e.g. PostgreSQL
    // `?password=...`, `?passfile=...`, `?sslpassword=...`, `?pwd=...`) before any dev-host
    // exception.
    // Standalone env var values inspect the complete query string up to `#` with zero delimiter
    // truncation. For prose descriptions, parse CommonMark inline code spans from index 0: if the
    // URI lies inside a closed code span, inspect up to that true span's closing delimiter (so
    // literal interior backticks before or inside the URI cannot truncate the query); otherwise
    // stop at whitespace / `"` / `` ` `` / `<` / `>`.
    let queryToken = tail;
    if (isProse) {
      const codeSpan = findEnclosingCodeSpan(value, match.index);
      if (codeSpan !== null) {
        queryToken = value.slice(match.index, codeSpan.end);
      } else {
        const queryTokenEnd = tail.search(/[\s"`<>]/);
        queryToken = queryTokenEnd === -1 ? tail : tail.slice(0, queryTokenEnd);
      }
    }
    const rawQueryIdx = queryToken.indexOf('?');
    if (rawQueryIdx !== -1) {
      const rawQuery = queryToken.slice(rawQueryIdx + 1).split('#')[0] ?? '';
      if (/(?:^|[&;])(?:password|pwd|passfile|sslpassword)\s*=/i.test(rawQuery)) {
        return true;
      }
      for (const paramKey of new URLSearchParams(rawQuery).keys()) {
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

function checkValueContent(
  targetId: string,
  env: EnvName | 'catalog',
  key: string,
  sourceFile: string,
  value: string,
  allowDevLoopback: boolean,
  violations: SecretGuardViolation[],
  isProse = false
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
  if (hasForbiddenDatabaseCredentialUri(value, allowDevLoopback, isProse)) {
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

    // Hard secret suffixes are ALWAYS checked BEFORE public prefixes (e.g. NEXT_PUBLIC_FOO_SECRET is refused).
    if (!KNOWN_PUBLIC_KEY_SUFFIXES.some(suffix => name.endsWith(suffix))) {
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

function checkResolvedVar(
  targetId: string,
  env: EnvName,
  item: ResolvedTargetVar,
  visibility: RepoVisibility,
  stsSecretNames: ReadonlySet<string>,
  violations: SecretGuardViolation[]
): void {
  const keysToCheck = item.key === item.canonicalKey ? [item.key] : [item.key, item.canonicalKey];
  checkKeyName(
    targetId,
    env,
    item.key,
    keysToCheck,
    item.sourceFile,
    item.allowPublicName,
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
}

function checkCatalogEntry(
  entry: CatalogEntry,
  visibility: RepoVisibility,
  stsSecretNames: ReadonlySet<string>,
  violations: SecretGuardViolation[]
): void {
  // Always screen human-readable description (including manual entries) because docs.ts renders it.
  checkValueContent(
    'catalog',
    'catalog',
    entry.canonicalKey,
    entry.sourceFile,
    entry.description,
    false,
    violations,
    true
  );

  const allKeys = new Set<string>([entry.canonicalKey]);
  for (const binding of entry.bindings) {
    allKeys.add(binding.key);
  }
  checkKeyName(
    'catalog',
    'catalog',
    entry.canonicalKey,
    [...allKeys],
    entry.sourceFile,
    entry.allowPublicName,
    visibility,
    stsSecretNames,
    violations
  );

  if (entry.manual) {
    return;
  }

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
