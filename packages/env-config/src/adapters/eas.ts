import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ProtectedVarConflictError, type ReconcilePlan } from '../diff';

const execFileAsync = promisify(execFile);

export type EasCommandResult = {
  stdout: string;
  stderr: string;
};

export type EasCommandRunner = (
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv }
) => Promise<EasCommandResult>;

export type EasAdapterDeps = {
  expoToken: string;
  projectDir: string;
  easBin?: string;
  run?: EasCommandRunner;
};

export type EasManagedRecord = {
  key: string;
  value: string;
  /** All EAS environments attached to this record (e.g. `['production']` or `['production', 'preview']`). */
  environments: string[];
};

export type EasReadResult = {
  current: Map<string, string>;
  records: Map<string, EasManagedRecord>;
  /** Keys skipped because they are secret, sensitive, unknown visibility, or shared across environments. */
  skippedProtected: string[];
};

/** Allowlisted host env variables forwarded to the EAS child process (never forwards GITHUB_TOKEN/VERCEL_TOKEN). */
const EAS_CHILD_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'CI',
  'NODE_ENV',
  'COREPACK_HOME',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
] as const;

function buildSafeEasEnv(expoToken: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    EXPO_TOKEN: expoToken,
    EAS_NO_VCS: '1',
  };
  for (const key of EAS_CHILD_ENV_ALLOWLIST) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  return env;
}

function defaultRunner(easBin: string): EasCommandRunner {
  return async (args, options) => {
    try {
      const { stdout, stderr } = await execFileAsync(easBin, [...args], {
        cwd: options.cwd,
        env: options.env,
        maxBuffer: 10 * 1024 * 1024,
      });
      return { stdout, stderr };
    } catch (error) {
      // Never echo raw argv (which includes `--value`) or raw stderr in error messages.
      let code = 'unknown';
      if (typeof error === 'object' && error !== null && 'code' in error) {
        const rawCode = error.code;
        if (typeof rawCode === 'number' || typeof rawCode === 'string') {
          code = String(rawCode);
        }
      }
      const subcommand = args[0] ?? 'env';
      throw new Error(`EAS command '${subcommand}' failed (exit code: ${code})`);
    }
  };
}

const KNOWN_EAS_FIELDS = new Set([
  'id',
  'name',
  'value',
  'scope',
  'visibility',
  'environments',
  'updated at',
  'created at',
]);

function isPlaintextVisibility(visibility: string | undefined): boolean {
  if (!visibility) return false;
  const normalized = visibility.trim().toLowerCase();
  return normalized === 'public' || normalized === 'plaintext' || normalized === 'plain text';
}

function parseEnvironmentsField(raw: string | undefined): string[] {
  if (!raw) return ['production'];
  return raw
    .split(/[,\s]+/)
    .map(part => part.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Parses `eas env:list --environment production --format long` output (EAS CLI v27.9.0 format).
 *
 * Safety invariants:
 * - Recognizes EAS GraphQL `PUBLIC` (and `plaintext` / `plain text`) as plaintext; every other
 *   visibility (`SENSITIVE`, `SECRET`, or absent) is classified as protected and never modified.
 * - Preserves exact value column offsets without stripping intentional leading/trailing spaces,
 *   and treats multiline values or records shared across multiple EAS environments (e.g.
 *   `production, preview`) as protected so apply refuses to clobber non-production environments.
 */
export function parseEasLongEnvList(stdout: string): EasReadResult {
  const current = new Map<string, string>();
  const records = new Map<string, EasManagedRecord>();
  const skippedProtected: string[] = [];

  const blocks = stdout.split(/\r?\n[ \t]*\r?\n/);
  for (const block of blocks) {
    const rawLines = block.split(/\r?\n/).filter(line => line.length > 0);
    if (rawLines.length === 0) continue;

    let name: string | undefined;
    let value: string | undefined;
    let visibility: string | undefined;
    let environmentsRaw: string | undefined;
    let hasContinuationLine = false;
    let lastField: string | undefined;

    for (const rawLine of rawLines) {
      const match = /^([A-Za-z][A-Za-z ]*?)(\s{2,})(.*)$/.exec(rawLine);
      const candidateField = match?.[1]?.trim().toLowerCase();
      if (match && candidateField && KNOWN_EAS_FIELDS.has(candidateField)) {
        lastField = candidateField;
        const rawVal = match[3] ?? '';
        if (candidateField === 'name') name = rawVal.trim();
        else if (candidateField === 'value') value = rawVal;
        else if (candidateField === 'visibility') visibility = rawVal.trim();
        else if (candidateField === 'environments') environmentsRaw = rawVal.trim();
      } else if (lastField === 'value') {
        hasContinuationLine = true;
      }
    }

    if (!name) continue;
    const environments = parseEnvironmentsField(environmentsRaw);
    const isProductionExclusive = environments.length === 1 && environments[0] === 'production';

    if (!isPlaintextVisibility(visibility) || !isProductionExclusive || hasContinuationLine) {
      skippedProtected.push(name);
      continue;
    }

    const val = value ?? '';
    current.set(name, val);
    records.set(name, { key: name, value: val, environments });
  }

  return { current, records, skippedProtected };
}

function assertSupportedEasValue(key: string, value: string): void {
  if (value.length === 0) {
    throw new Error(`EAS variable '${key}' cannot have an empty string value`);
  }
  if (value.startsWith('-')) {
    throw new Error(`EAS variable '${key}' cannot start with '-' (EAS CLI flag ambiguity)`);
  }
  if (value.includes('\n') || value.includes('\r')) {
    throw new Error(`EAS variable '${key}' cannot contain newline characters`);
  }
}

/**
 * Reads production plaintext variables from EAS (`eas env:list` does not accept `--non-interactive`
 * in EAS CLI v27.9.0; specifying `--environment production` runs non-interactively).
 */
export async function readEasProductionPlainVars(deps: EasAdapterDeps): Promise<EasReadResult> {
  const run = deps.run ?? defaultRunner(deps.easBin ?? 'eas');
  const { stdout } = await run(['env:list', '--environment', 'production', '--format', 'long'], {
    cwd: deps.projectDir,
    env: buildSafeEasEnv(deps.expoToken),
  });
  return parseEasLongEnvList(stdout);
}

/**
 * Applies a reconciliation plan to EAS production-exclusive plaintext variables.
 * - Refuses to execute if `plan.conflicts` is non-empty (e.g. a desired key already exists as
 *   SECRET, SENSITIVE, or shared across preview/development).
 * - Creates WITHOUT `--force` so a concurrent secret can never be overwritten.
 * - Updates only verified production-exclusive plaintext records.
 */
export async function applyEasPlan(
  plan: ReconcilePlan,
  existingRecords: ReadonlyMap<string, EasManagedRecord>,
  deps: EasAdapterDeps
): Promise<void> {
  if (plan.conflicts.length > 0) {
    throw new ProtectedVarConflictError(plan.targetId, plan.conflicts);
  }

  const run = deps.run ?? defaultRunner(deps.easBin ?? 'eas');
  const env = buildSafeEasEnv(deps.expoToken);

  for (const op of plan.creates) {
    assertSupportedEasValue(op.key, op.value);
    await run(
      [
        'env:create',
        '--environment',
        'production',
        '--name',
        op.key,
        '--value',
        op.value,
        '--visibility',
        'plaintext',
        '--non-interactive',
      ],
      { cwd: deps.projectDir, env }
    );
  }

  for (const op of plan.updates) {
    const existing = existingRecords.get(op.key);
    if (!existing) {
      throw new Error(
        `Refusing EAS update for '${op.key}': no eligible production-exclusive plaintext record found`
      );
    }
    assertSupportedEasValue(op.key, op.after);
    await run(
      [
        'env:create',
        '--environment',
        'production',
        '--name',
        op.key,
        '--value',
        op.after,
        '--visibility',
        'plaintext',
        '--force',
        '--non-interactive',
      ],
      { cwd: deps.projectDir, env }
    );
  }

  for (const op of plan.deletes) {
    const existing = existingRecords.get(op.key);
    if (!existing) {
      throw new Error(
        `Refusing EAS delete for '${op.key}': no eligible production-exclusive plaintext record found`
      );
    }
    await run(['env:delete', 'production', '--variable-name', op.key, '--non-interactive'], {
      cwd: deps.projectDir,
      env,
    });
  }
}
