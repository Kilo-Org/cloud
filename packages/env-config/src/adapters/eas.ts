import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ReconcilePlan } from '../diff';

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

export type EasReadResult = {
  current: Map<string, string>;
  skippedProtected: string[];
};

function defaultRunner(easBin: string): EasCommandRunner {
  return async (args, options) => {
    const { stdout, stderr } = await execFileAsync(easBin, [...args], {
      cwd: options.cwd,
      env: options.env,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { stdout, stderr };
  };
}

/**
 * Parses `eas env:list --environment production --format long` output into plaintext vars and
 * protected (`secret`/`sensitive`) var names.
 */
export function parseEasLongEnvList(stdout: string): EasReadResult {
  const current = new Map<string, string>();
  const skippedProtected: string[] = [];

  const blocks = stdout.split(/\r?\n\s*\r?\n/);
  for (const block of blocks) {
    let name: string | undefined;
    let value: string | undefined;
    let visibility: string | undefined;

    for (const rawLine of block.split(/\r?\n/)) {
      const match = /^([A-Za-z][A-Za-z ]*?)\s{2,}(.*)$/.exec(rawLine.trimEnd());
      if (!match) continue;
      const field = match[1]?.trim().toLowerCase();
      const val = match[2] ?? '';
      if (field === 'name') name = val.trim();
      else if (field === 'value') value = val;
      else if (field === 'visibility') visibility = val.trim().toLowerCase();
    }

    if (!name) continue;
    if (visibility === 'plaintext' || visibility === 'plain text') {
      current.set(name, value ?? '');
    } else {
      skippedProtected.push(name);
    }
  }

  return { current, skippedProtected };
}

function buildEasEnv(expoToken: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, EXPO_TOKEN: expoToken };
  // Never pass GitHub OIDC request tokens into third-party CLIs.
  delete env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  delete env.ACTIONS_ID_TOKEN_REQUEST_URL;
  return env;
}

/**
 * Reads production plaintext variables from EAS. Secret and sensitive variables are skipped.
 */
export async function readEasProductionPlainVars(deps: EasAdapterDeps): Promise<EasReadResult> {
  const run = deps.run ?? defaultRunner(deps.easBin ?? 'eas');
  const { stdout } = await run(
    ['env:list', '--environment', 'production', '--format', 'long', '--non-interactive'],
    { cwd: deps.projectDir, env: buildEasEnv(deps.expoToken) }
  );
  return parseEasLongEnvList(stdout);
}

/**
 * Applies a reconciliation plan to EAS production plaintext variables.
 * Never creates, updates, or deletes `secret` or `sensitive` EAS variables.
 */
export async function applyEasPlan(plan: ReconcilePlan, deps: EasAdapterDeps): Promise<void> {
  const run = deps.run ?? defaultRunner(deps.easBin ?? 'eas');
  const env = buildEasEnv(deps.expoToken);

  for (const op of plan.creates) {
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
        '--force',
        '--non-interactive',
      ],
      { cwd: deps.projectDir, env }
    );
  }

  for (const op of plan.updates) {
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
    await run(['env:delete', 'production', '--variable-name', op.key, '--non-interactive'], {
      cwd: deps.projectDir,
      env,
    });
  }
}
