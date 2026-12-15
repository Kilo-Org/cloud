#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatReconcilePlan } from './diff';
import { exportLocalTargetVars } from './adapters/local-dev';
import {
  hashTargetProductionVars,
  loadAndValidateManifest,
  reconcileRemoteTargets,
  syncTrackedFiles,
} from './reconcile';

type RemoteKind = 'github-repo' | 'github-env' | 'vercel' | 'eas';

type ParsedArgs = {
  command: string;
  manifestPath?: string;
  repoRoot: string;
  stsPolicyDir?: string;
  docsPath?: string;
  targets: string[];
  kinds: RemoteKind[];
  failOnDiff: boolean;
  json: boolean;
};

const VALID_REMOTE_KINDS: Record<string, RemoteKind> = {
  github: 'github-repo',
  'github-repo': 'github-repo',
  'github-env': 'github-env',
  vercel: 'vercel',
  eas: 'eas',
};

function parseArgs(argv: readonly string[]): ParsedArgs {
  const command = argv[0] ?? 'help';
  let manifestPath: string | undefined;
  let repoRoot = process.cwd();
  let stsPolicyDir: string | undefined;
  let docsPath: string | undefined;
  const targets: string[] = [];
  const kinds: RemoteKind[] = [];
  let failOnDiff = false;
  let json = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--manifest' && argv[i + 1]) {
      manifestPath = argv[++i];
    } else if (arg === '--repo-root' && argv[i + 1]) {
      repoRoot = path.resolve(argv[++i] ?? '.');
    } else if (arg === '--sts-policy-dir' && argv[i + 1]) {
      stsPolicyDir = argv[++i];
    } else if (arg === '--docs' && argv[i + 1]) {
      docsPath = argv[++i];
    } else if (arg === '--target' && argv[i + 1]) {
      const value = argv[++i];
      if (value) targets.push(...value.split(',').filter(Boolean));
    } else if (arg === '--kind' && argv[i + 1]) {
      const value = argv[++i];
      if (value) {
        for (const item of value.split(',').filter(Boolean)) {
          if (item === 'github') {
            kinds.push('github-repo', 'github-env');
            continue;
          }
          const mapped = VALID_REMOTE_KINDS[item];
          if (!mapped) {
            throw new Error(`Unknown --kind '${item}' (expected github, vercel, or eas)`);
          }
          kinds.push(mapped);
        }
      }
    } else if (arg === '--fail-on-diff') {
      failOnDiff = true;
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`Unknown argument: ${arg ?? ''}`);
    }
  }

  return {
    command,
    manifestPath,
    repoRoot,
    stsPolicyDir,
    docsPath,
    targets,
    kinds,
    failOnDiff,
    json,
  };
}

function resolveDefaultManifestPath(repoRoot: string, explicit?: string): string {
  if (explicit) return path.resolve(repoRoot, explicit);
  const dirCandidate = path.join(repoRoot, 'config', 'env');
  if (fs.existsSync(dirCandidate)) return dirCandidate;
  const fileCandidate = path.join(repoRoot, 'env.yaml');
  if (fs.existsSync(fileCandidate)) return fileCandidate;
  return dirCandidate;
}

function resolveDefaultStsPolicyDir(repoRoot: string, explicit?: string): string | undefined {
  if (explicit) return path.resolve(repoRoot, explicit);
  const candidate = path.join(repoRoot, 'services', 'sts', 'policy');
  return fs.existsSync(candidate) ? candidate : undefined;
}

export async function runCli(
  argv: readonly string[],
  io: { stdout: (line: string) => void; stderr: (line: string) => void } = {
    stdout: line => {
      process.stdout.write(`${line}\n`);
    },
    stderr: line => {
      process.stderr.write(`${line}\n`);
    },
  }
): Promise<number> {
  const args = parseArgs(argv);

  if (args.command === 'help' || args.command === '--help' || args.command === '-h') {
    io.stdout(
      [
        'Usage: kilo-env-config <command> [options]',
        '',
        'Commands:',
        '  validate      Validate manifest schema, target collisions, and secret-leak guardrails',
        '  sync-files    Update wrangler.jsonc vars and ENVIRONMENT.md from manifest',
        '  check-files   Fail if any wrangler.jsonc or ENVIRONMENT.md differs from manifest',
        '  plan          Show authoritative diff against remote targets (GitHub/Vercel/EAS)',
        '  apply         Reconcile manifest onto remote targets (GitHub/Vercel/EAS)',
        '  dump-target   Print resolved local dev vars for one target as JSON',
        '  hash-target   Print SHA-256 digest of a target production vars (for deploy gating)',
        '',
        'Options:',
        '  --manifest <path>        Manifest directory or env.yaml (default: config/env or env.yaml)',
        '  --repo-root <path>       Repository root (default: cwd)',
        '  --sts-policy-dir <path>  STS policy directory for secret cross-check',
        '  --docs <path>            Markdown file to splice catalog into (e.g. ENVIRONMENT.md)',
        '  --target <id[,id]>       Filter to specific target id(s)',
        '  --kind <k[,k]>           Filter remote targets by kind (github, vercel, eas)',
        '  --fail-on-diff           Exit with code 2 when `plan` finds drift',
        '  --json                   Output structured JSON',
      ].join('\n')
    );
    return 0;
  }

  const manifestPath = resolveDefaultManifestPath(args.repoRoot, args.manifestPath);
  const stsPolicyDir = resolveDefaultStsPolicyDir(args.repoRoot, args.stsPolicyDir);
  const validation = loadAndValidateManifest({ manifestPath, stsPolicyDir });

  if (!validation.ok) {
    io.stderr(
      `Secret-leak guard failed with ${String(validation.violations.length)} violation(s):`
    );
    for (const v of validation.violations) {
      io.stderr(`  - [${v.kind}] ${v.sourceFile} (${v.target} ${v.env} ${v.key}): ${v.message}`);
    }
    return 1;
  }

  const { manifest } = validation;
  const targetFilter = args.targets.length > 0 ? new Set(args.targets) : undefined;
  const kindFilter = args.kinds.length > 0 ? new Set(args.kinds) : undefined;

  if (args.command === 'validate') {
    const summary = {
      ok: true,
      visibility: manifest.visibility,
      targets: manifest.targets.size,
      variables: manifest.catalog.length,
    };
    io.stdout(
      args.json
        ? JSON.stringify(summary, null, 2)
        : `Manifest valid: ${String(summary.targets)} targets, ${String(summary.variables)} variables (visibility=${summary.visibility})`
    );
    return 0;
  }

  if (args.command === 'sync-files' || args.command === 'check-files') {
    const write = args.command === 'sync-files';
    const changes = syncTrackedFiles({
      manifest,
      repoRoot: args.repoRoot,
      write,
      docsPath: args.docsPath,
      targetFilter,
    });
    const dirty = changes.filter(c => c.changed);
    if (args.json) {
      io.stdout(JSON.stringify(changes, null, 2));
    } else {
      for (const change of changes) {
        if (change.plan) {
          io.stdout(formatReconcilePlan(change.plan));
        } else {
          io.stdout(
            `[${change.targetId}] ${change.changed ? 'changed' : 'in sync'} (${change.filePath})`
          );
        }
      }
    }
    if (!write && dirty.length > 0) {
      io.stderr(
        `${String(dirty.length)} tracked file(s) out of sync with manifest. Run sync-files to update.`
      );
      return 2;
    }
    return 0;
  }

  if (args.command === 'plan' || args.command === 'apply') {
    const plans = await reconcileRemoteTargets({
      manifest,
      repoRoot: args.repoRoot,
      apply: args.command === 'apply',
      auth: {
        githubToken: process.env.GITHUB_TOKEN,
        vercelToken: process.env.VERCEL_TOKEN,
        expoToken: process.env.EXPO_TOKEN,
      },
      targetFilter,
      kindFilter,
    });
    if (args.json) {
      io.stdout(JSON.stringify(plans, null, 2));
    } else {
      for (const plan of plans) {
        io.stdout(formatReconcilePlan(plan));
      }
    }
    const anyChanges = plans.some(plan => plan.hasChanges);
    if (args.command === 'plan' && args.failOnDiff && anyChanges) {
      return 2;
    }
    return 0;
  }

  if (args.command === 'dump-target') {
    const targetId = args.targets[0];
    if (!targetId) {
      io.stderr('dump-target requires --target <target-id>');
      return 1;
    }
    const entries = exportLocalTargetVars(manifest, targetId);
    io.stdout(JSON.stringify(entries, null, 2));
    return 0;
  }

  if (args.command === 'hash-target') {
    const targetId = args.targets[0];
    if (!targetId) {
      io.stderr('hash-target requires --target <target-id>');
      return 1;
    }
    const hash = hashTargetProductionVars(manifest, targetId);
    io.stdout(args.json ? JSON.stringify({ targetId, sha256: hash }) : hash);
    return 0;
  }

  io.stderr(`Unknown command '${args.command}'. Run with --help for usage.`);
  return 1;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  runCli(process.argv.slice(2))
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
