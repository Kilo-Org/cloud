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
  | 'secret_value_pattern'
  | 'vercel_identity_mismatch';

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
  workload: z.string().optional(),
  identity: z
    .object({
      kind: z.string(),
      teamSlug: z.string().optional(),
      teamId: z.string().optional(),
      projectId: z.string().optional(),
      projectName: z.string().optional(),
    })
    .optional(),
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

export type StsVercelIdentity = {
  workload: string;
  sourceFile: string;
  teamSlug: string;
  teamId: string;
  projectId: string;
  projectName: string;
};

export type StsPolicyMetadata = {
  secretNames: Set<string>;
  vercelIdentities: StsVercelIdentity[];
};

/**
 * Extracts declared secret names and `vercel-oidc` identities from an STS policy directory
 * (`services/sts/policy/`). Fails closed when `requireDirectory` is true and the directory is
 * missing or any policy file cannot be parsed.
 */
export function loadStsPolicyMetadata(
  stsPolicyDir: string,
  options: { requireDirectory?: boolean } = {}
): StsPolicyMetadata {
  const secretNames = new Set<string>();
  const vercelIdentities: StsVercelIdentity[] = [];
  if (!fs.existsSync(stsPolicyDir)) {
    if (options.requireDirectory) {
      throw new Error(`STS policy directory does not exist: ${stsPolicyDir}`);
    }
    return { secretNames, vercelIdentities };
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
    const identity = parsed.data.identity;
    if (identity?.kind === 'vercel-oidc') {
      if (
        identity.teamSlug === undefined ||
        identity.teamId === undefined ||
        identity.projectId === undefined ||
        identity.projectName === undefined
      ) {
        throw new Error(
          `Incomplete vercel-oidc identity in '${entry.name}' during Vercel identity cross-check`
        );
      }
      vercelIdentities.push({
        workload: parsed.data.workload ?? entry.name.replace(/\.ya?ml$/, ''),
        sourceFile: entry.name,
        teamSlug: identity.teamSlug,
        teamId: identity.teamId,
        projectId: identity.projectId,
        projectName: identity.projectName,
      });
    }
  }
  if (options.requireDirectory && loadedPolicyFiles === 0) {
    throw new Error(`No STS policy YAML files found in required directory: ${stsPolicyDir}`);
  }
  return { secretNames, vercelIdentities };
}

/**
 * Extracts every declared secret name (including `localOnlySecrets` and `aliases`) from an STS
 * policy directory (`services/sts/policy/`).
 */
export function loadStsSecretNames(
  stsPolicyDir: string,
  options: { requireDirectory?: boolean } = {}
): Set<string> {
  return loadStsPolicyMetadata(stsPolicyDir, options).secretNames;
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

type CanonicalVercelTarget = {
  targetId: string;
  projectName: string;
  projectId: string;
  teamId?: string;
};

const CANONICAL_VERCEL_TEAM_SLUG = 'kilocode';

/** STS workload names that differ from their canonical Vercel project name. */
const VERCEL_WORKLOAD_PROJECT_NAME_ALIASES = new Map<string, string>([['web', 'kilocode-app']]);

function vercelProjectVarSuffix(projectName: string): string {
  const suffix = projectName.startsWith('kilocode-')
    ? projectName.slice('kilocode-'.length)
    : projectName;
  return suffix
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function canonicalTargetsForWorkload(
  canonicalTargets: readonly CanonicalVercelTarget[],
  workload: string
): CanonicalVercelTarget[] {
  const candidateNames = new Set<string>([
    workload,
    workload.startsWith('kilocode-') ? workload : `kilocode-${workload}`,
  ]);
  const alias = VERCEL_WORKLOAD_PROJECT_NAME_ALIASES.get(workload);
  if (alias !== undefined) {
    candidateNames.add(alias);
  }
  return canonicalTargets.filter(target => candidateNames.has(target.projectName));
}

export type VercelIdentityGuardOptions = {
  stsVercelIdentities?: readonly StsVercelIdentity[];
};

/**
 * Cross-validates Vercel project/team identities from the target registry against GitHub Actions
 * variables and STS `vercel-oidc` policies. Manifests without Vercel targets pass unchanged.
 */
export function runVercelIdentityGuard(
  manifest: LoadedManifest,
  options: VercelIdentityGuardOptions = {}
): SecretGuardViolation[] {
  const violations: SecretGuardViolation[] = [];
  const seen = new Set<string>();
  const push = (target: string, key: string, sourceFile: string, message: string): void => {
    const dedupeKey = `vercel_identity_mismatch|${sourceFile}|${key}|${message}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    violations.push({
      kind: 'vercel_identity_mismatch',
      target,
      env: 'production',
      key,
      sourceFile,
      message,
    });
  };

  const canonicalTargets: CanonicalVercelTarget[] = [];
  for (const target of manifest.targets.values()) {
    if (target.definition.kind !== 'vercel') continue;
    canonicalTargets.push({
      targetId: target.id,
      projectName: target.definition.projectName,
      projectId: target.definition.projectId,
      teamId: target.definition.teamId,
    });
  }
  if (canonicalTargets.length === 0) {
    return violations;
  }

  const targetSource = manifest.rootPath;
  const byProjectName = new Map<string, CanonicalVercelTarget>();
  const byProjectId = new Map<string, CanonicalVercelTarget>();
  let canonicalTeamId: string | undefined;
  for (const target of canonicalTargets) {
    const sameName = byProjectName.get(target.projectName);
    if (sameName !== undefined) {
      push(
        target.targetId,
        'projectName',
        targetSource,
        `Vercel targets '${sameName.targetId}' and '${target.targetId}' both declare projectName '${target.projectName}'`
      );
    } else {
      byProjectName.set(target.projectName, target);
    }
    const sameId = byProjectId.get(target.projectId);
    if (sameId !== undefined) {
      push(
        target.targetId,
        'projectId',
        targetSource,
        `Vercel targets '${sameId.targetId}' and '${target.targetId}' both declare projectId '${target.projectId}'`
      );
    } else {
      byProjectId.set(target.projectId, target);
    }
    if (target.teamId !== undefined) {
      if (canonicalTeamId === undefined) {
        canonicalTeamId = target.teamId;
      } else if (target.teamId !== canonicalTeamId) {
        push(
          target.targetId,
          'teamId',
          targetSource,
          `Vercel target '${target.targetId}' declares teamId '${target.teamId}', expected '${canonicalTeamId}'`
        );
      }
    }
  }

  const expectedProjectVars = new Map<string, CanonicalVercelTarget>();
  for (const target of canonicalTargets) {
    expectedProjectVars.set(
      `VERCEL_PROJECT_ID_${vercelProjectVarSuffix(target.projectName)}`,
      target
    );
  }

  for (const target of manifest.targets.values()) {
    if (target.definition.kind !== 'github-repo') continue;
    let githubVarSourceFile = targetSource;
    for (const variable of target.production.values()) {
      githubVarSourceFile = variable.sourceFile;
      break;
    }
    const orgVar = target.production.get('VERCEL_ORG_ID');
    if (canonicalTeamId !== undefined) {
      if (orgVar === undefined) {
        push(
          target.id,
          'VERCEL_ORG_ID',
          githubVarSourceFile,
          `GitHub variable 'VERCEL_ORG_ID' is missing, but Vercel targets declare teamId '${canonicalTeamId}'`
        );
      } else if (orgVar.value !== canonicalTeamId) {
        push(
          target.id,
          'VERCEL_ORG_ID',
          orgVar.sourceFile,
          `GitHub variable 'VERCEL_ORG_ID' is '${orgVar.value}', but Vercel targets declare teamId '${canonicalTeamId}'`
        );
      }
    }
    for (const [varKey, vercelTarget] of expectedProjectVars) {
      const projectVar = target.production.get(varKey);
      if (projectVar === undefined) {
        push(
          target.id,
          varKey,
          githubVarSourceFile,
          `GitHub variable '${varKey}' is missing, but Vercel target '${vercelTarget.targetId}' declares projectId '${vercelTarget.projectId}'`
        );
        continue;
      }
      if (projectVar.value === vercelTarget.projectId) continue;
      push(
        target.id,
        varKey,
        projectVar.sourceFile,
        `GitHub variable '${varKey}' is '${projectVar.value}', but Vercel target '${vercelTarget.targetId}' declares projectId '${vercelTarget.projectId}'`
      );
    }
  }

  for (const identity of options.stsVercelIdentities ?? []) {
    const workloadTargets = canonicalTargetsForWorkload(canonicalTargets, identity.workload);
    const matchingTargets =
      workloadTargets.length > 0
        ? workloadTargets
        : canonicalTargets.filter(
            target =>
              target.projectName === identity.projectName || target.projectId === identity.projectId
          );
    for (const target of matchingTargets) {
      if (identity.teamSlug !== CANONICAL_VERCEL_TEAM_SLUG) {
        push(
          target.targetId,
          'teamSlug',
          identity.sourceFile,
          `STS policy '${identity.workload}' declares teamSlug '${identity.teamSlug}', expected '${CANONICAL_VERCEL_TEAM_SLUG}'`
        );
      }
      if (identity.projectName !== target.projectName) {
        push(
          target.targetId,
          'projectName',
          identity.sourceFile,
          `STS policy '${identity.workload}' declares projectName '${identity.projectName}', but Vercel target '${target.targetId}' declares '${target.projectName}'`
        );
      }
      if (identity.projectId !== target.projectId) {
        push(
          target.targetId,
          'projectId',
          identity.sourceFile,
          `STS policy '${identity.workload}' declares projectId '${identity.projectId}', but Vercel target '${target.targetId}' declares '${target.projectId}'`
        );
      }
      const expectedTeamId =
        target.teamId ??
        (identity.teamSlug === CANONICAL_VERCEL_TEAM_SLUG ? canonicalTeamId : undefined);
      if (expectedTeamId !== undefined && identity.teamId !== expectedTeamId) {
        push(
          target.targetId,
          'teamId',
          identity.sourceFile,
          `STS policy '${identity.workload}' declares teamId '${identity.teamId}', expected '${expectedTeamId}'`
        );
      }
    }
    if (matchingTargets.length === 0) {
      if (identity.teamSlug !== CANONICAL_VERCEL_TEAM_SLUG) {
        push(
          `sts:${identity.workload}`,
          'teamSlug',
          identity.sourceFile,
          `STS policy '${identity.workload}' declares teamSlug '${identity.teamSlug}', expected '${CANONICAL_VERCEL_TEAM_SLUG}'`
        );
      }
      if (
        identity.teamSlug === CANONICAL_VERCEL_TEAM_SLUG &&
        canonicalTeamId !== undefined &&
        identity.teamId !== canonicalTeamId
      ) {
        push(
          `sts:${identity.workload}`,
          'teamId',
          identity.sourceFile,
          `STS policy '${identity.workload}' declares teamId '${identity.teamId}', expected '${canonicalTeamId}'`
        );
      }
    }
  }

  return violations;
}
