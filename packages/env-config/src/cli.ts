#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatReconcilePlan, summarizeReconcilePlan } from './diff';
import { exportLocalTargetVars } from './adapters/local-dev';
import {
  hashTargetProductionVars,
  loadAndValidateManifest,
  reconcileRemoteTargets,
  syncTrackedFiles,
} from './reconcile';
import type { RepoVisibility } from './schema';

type RemoteKind = 'github-repo' | 'github-env' | 'vercel' | 'eas';

type ParsedArgs = {
  command: string;
  manifestPath?: string;
  repoRoot: string;
  stsPolicyDir?: string;
  docsPath?: string;
  enforcedVisibility?: RepoVisibility;
  targets: string[];
  targetFlagProvided: boolean;
  kinds: RemoteKind[];
  kindFlagProvided: boolean;
  protectedKeys: string[];
  allowEasPrune: boolean;
  allowMissing: boolean;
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
  let enforcedVisibility: RepoVisibility | undefined;
  const targets: string[] = [];
  let targetFlagProvided = false;
  const kinds: RemoteKind[] = [];
  let kindFlagProvided = false;
  const protectedKeys: string[] = [];
  let allowEasPrune = false;
  let allowMissing = false;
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
    } else if (arg === '--visibility' && argv[i + 1]) {
      const rawVis = argv[++i];
      if (rawVis !== 'public' && rawVis !== 'private') {
        throw new Error(`Invalid --visibility '${rawVis ?? ''}' (expected public or private)`);
      }
      enforcedVisibility = rawVis;
    } else if (arg === '--target') {
      targetFlagProvided = true;
      const value = argv[++i];
      if (!value) throw new Error('--target requires a non-empty target id');
      const items = value
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      if (items.length === 0) {
        throw new Error('--target must name at least one target id');
      }
      targets.push(...items);
    } else if (arg === '--kind') {
      kindFlagProvided = true;
      const value = argv[++i];
      if (!value) throw new Error('--kind requires github, vercel, or eas');
      const items = value
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      if (items.length === 0) {
        throw new Error('--kind must name at least one kind (github, vercel, eas)');
      }
      for (const item of items) {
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
    } else if (arg === '--protect-key') {
      const value = argv[++i];
      if (!value) throw new Error('--protect-key requires a comma-separated key list');
      const items = value
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      if (items.length === 0) throw new Error('--protect-key must name at least one key');
      protectedKeys.push(...items);
    } else if (arg === '--allow-eas-prune') {
      allowEasPrune = true;
    } else if (arg === '--allow-missing') {
      allowMissing = true;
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
    enforcedVisibility,
    targets,
    targetFlagProvided,
    kinds,
    kindFlagProvided,
    protectedKeys,
    allowEasPrune,
    allowMissing,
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
        '  --visibility <public|private>  Trusted caller visibility ceiling (public cannot be relaxed)',
        '  --docs <path>            Markdown file to splice catalog into (e.g. ENVIRONMENT.md)',
        '  --target <id[,id]>       Filter to specific target id(s)',
        '  --kind <k[,k]>           Filter remote targets by kind (github, vercel, eas)',
        '  --protect-key <k[,k]>    Caller-protected control-plane keys never modified or pruned',
        '  --allow-eas-prune        Explicitly permit EAS deletion in an exclusive maintenance window',
        '  --fail-on-diff           Exit with code 2 when `plan` finds drift (conflicts exit 1)',
        '  --json                   Output structured key/action JSON (never prints raw values)',
      ].join('\n')
    );
    return 0;
  }

  const manifestPath = resolveDefaultManifestPath(args.repoRoot, args.manifestPath);
  const stsPolicyDir = resolveDefaultStsPolicyDir(args.repoRoot, args.stsPolicyDir);
  const enforcedVisibility: RepoVisibility = args.enforcedVisibility ?? 'public';
  const validation = loadAndValidateManifest({
    manifestPath,
    stsPolicyDir,
    requireStsPolicyDir: args.stsPolicyDir !== undefined,
    enforcedVisibility,
  });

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

  // Fail closed on any unknown --target ID (except `hash-target --allow-missing`, which reports
  // an undeclared target as absent after validating the manifest).
  if (!(args.command === 'hash-target' && args.allowMissing)) {
    for (const targetId of args.targets) {
      if (!manifest.targets.has(targetId)) {
        io.stderr(`Unknown --target '${targetId}' (not declared in manifest)`);
        return 1;
      }
    }
  }

  const targetFilter = args.targetFlagProvided ? new Set(args.targets) : undefined;
  const kindFilter = args.kindFlagProvided ? new Set(args.kinds) : undefined;

  if (args.command === 'validate') {
    const effectiveVisibility =
      enforcedVisibility === 'public' || manifest.visibility === 'public' ? 'public' : 'private';
    const summary = {
      ok: true,
      visibility: effectiveVisibility,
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
    if (args.kindFlagProvided) {
      io.stderr(`--kind is only supported for remote commands (plan/apply), not '${args.command}'`);
      return 1;
    }
    if (targetFilter) {
      const matchedWorker = [...targetFilter].some(
        id => manifest.targets.get(id)?.definition.kind === 'worker'
      );
      if (!matchedWorker) {
        io.stderr('No worker target matched --target filter');
        return 1;
      }
    }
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
      io.stdout(
        JSON.stringify(
          changes.map(c => ({
            targetId: c.targetId,
            filePath: c.filePath,
            changed: c.changed,
            plan: c.plan ? summarizeReconcilePlan(c.plan) : undefined,
          })),
          null,
          2
        )
      );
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
        allowEasPrune: args.allowEasPrune,
      },
      targetFilter,
      kindFilter,
      protectedKeys: args.protectedKeys.length > 0 ? new Set(args.protectedKeys) : undefined,
    });
    if ((args.targetFlagProvided || args.kindFlagProvided) && plans.length === 0) {
      io.stderr('No remote target matched the provided --target / --kind filter');
      return 1;
    }
    if (args.json) {
      io.stdout(JSON.stringify(plans.map(summarizeReconcilePlan), null, 2));
    } else {
      for (const plan of plans) {
        io.stdout(formatReconcilePlan(plan));
      }
    }
    const anyConflicts = plans.some(plan => plan.conflicts.length > 0);
    if (anyConflicts) {
      io.stderr('Reconciliation blocked by protected/secret key conflicts');
      return 1;
    }
    const anyChanges = plans.some(plan => plan.hasChanges);
    if (args.command === 'plan' && args.failOnDiff && anyChanges) {
      return 2;
    }
    return 0;
  }

  if (args.command === 'has-targets') {
    let matched = 0;
    for (const target of manifest.targets.values()) {
      const { kind } = target.definition;
      if (kind === 'worker' || kind === 'local') continue;
      if (targetFilter && !targetFilter.has(target.id)) continue;
      if (kindFilter && !kindFilter.has(kind)) continue;
      matched++;
    }
    if (args.targetFlagProvided && matched === 0) {
      io.stderr('No remote target matched the provided --target / --kind filter');
      return 1;
    }
    io.stdout(matched > 0 ? 'true' : 'false');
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
    if (args.allowMissing && !manifest.targets.has(targetId)) {
      io.stdout(args.json ? JSON.stringify({ targetId, sha256: null }) : 'absent');
      return 0;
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
