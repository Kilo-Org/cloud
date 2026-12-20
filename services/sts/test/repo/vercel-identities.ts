import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { repoRoot } from './repo';

export const VERCEL_IDENTITY_PATHS = {
  targetsYaml: 'config/env/targets.yaml',
  githubYaml: 'config/env/github.yaml',
  vercelOidcAction: '.github/actions/vercel-oidc-token/action.yml',
  promoteWorkflow: '.github/workflows/promote-vercel-deployment.yml',
  permissionPolicyEtagScript: 'scripts/check-permission-policy-etag.mjs',
  internalReadProxyVercel: 'services/internal-read-proxy/src/billing/vercel.ts',
} as const;

export type VercelIdentitySurface = {
  targetsYaml: string;
  githubYaml: string;
  stsPolicies: Record<string, string>;
  vercelOidcAction: string;
  promoteWorkflow: string;
  permissionPolicyEtagScript: string;
  internalReadProxyVercel: string;
};

export type VercelIdentityViolation = {
  file: string;
  subject: string;
  message: string;
};

type CanonicalTarget = {
  targetId: string;
  projectName: string;
  projectId: string;
  teamId?: string;
};

const CANONICAL_VERCEL_TEAM_SLUG = 'kilocode';

/** STS workload names that differ from their canonical Vercel project name. */
const VERCEL_WORKLOAD_PROJECT_NAME_ALIASES = new Map<string, string>([['web', 'kilocode-app']]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
  canonicalTargets: readonly CanonicalTarget[],
  workload: string
): CanonicalTarget[] {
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

function policyFilePath(file: string): string {
  return `services/sts/policy/${file}`;
}

function extractConst(source: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*['"]([^'"]+)['"]`).exec(source);
  return match?.[1];
}

/** Reads every file surface that pins or consumes the canonical Vercel identities. */
export function readVercelIdentitySurface(root = repoRoot): VercelIdentitySurface {
  const stsPolicyDir = join(root, 'services/sts/policy');
  const stsPolicies = Object.fromEntries(
    readdirSync(stsPolicyDir)
      .filter(name => name.endsWith('.yaml') || name.endsWith('.yml'))
      .sort()
      .map(name => [name, readFileSync(join(stsPolicyDir, name), 'utf8')])
  );
  return {
    targetsYaml: readFileSync(join(root, VERCEL_IDENTITY_PATHS.targetsYaml), 'utf8'),
    githubYaml: readFileSync(join(root, VERCEL_IDENTITY_PATHS.githubYaml), 'utf8'),
    stsPolicies,
    vercelOidcAction: readFileSync(join(root, VERCEL_IDENTITY_PATHS.vercelOidcAction), 'utf8'),
    promoteWorkflow: readFileSync(join(root, VERCEL_IDENTITY_PATHS.promoteWorkflow), 'utf8'),
    permissionPolicyEtagScript: readFileSync(
      join(root, VERCEL_IDENTITY_PATHS.permissionPolicyEtagScript),
      'utf8'
    ),
    internalReadProxyVercel: readFileSync(
      join(root, VERCEL_IDENTITY_PATHS.internalReadProxyVercel),
      'utf8'
    ),
  };
}

/**
 * Cross-validates every Vercel team/project identity consumer against `config/env/targets.yaml`:
 * GitHub Actions variables, STS vercel-oidc policies, and pinned CI/script/service identifiers.
 */
export function validateVercelIdentities(
  surface: VercelIdentitySurface
): VercelIdentityViolation[] {
  const violations: VercelIdentityViolation[] = [];
  const report = (file: string, subject: string, message: string): void => {
    violations.push({ file, subject, message });
  };

  let targetsDocument: unknown;
  try {
    targetsDocument = parseYaml(surface.targetsYaml);
  } catch {
    report(VERCEL_IDENTITY_PATHS.targetsYaml, 'targets', 'failed to parse YAML');
    return violations;
  }
  const targetsRecord =
    isRecord(targetsDocument) && isRecord(targetsDocument.targets) ? targetsDocument.targets : {};

  const canonicalTargets: CanonicalTarget[] = [];
  for (const [targetId, definition] of Object.entries(targetsRecord)) {
    if (!isRecord(definition) || definition.kind !== 'vercel') continue;
    const { projectName, projectId, teamId } = definition;
    if (typeof projectName !== 'string' || typeof projectId !== 'string') {
      report(
        VERCEL_IDENTITY_PATHS.targetsYaml,
        targetId,
        'vercel target requires string projectName and projectId'
      );
      continue;
    }
    if (teamId !== undefined && typeof teamId !== 'string') {
      report(VERCEL_IDENTITY_PATHS.targetsYaml, targetId, 'vercel target teamId must be a string');
      continue;
    }
    canonicalTargets.push({ targetId, projectName, projectId, teamId });
  }
  if (canonicalTargets.length === 0) {
    return violations;
  }

  const byProjectName = new Map<string, CanonicalTarget>();
  const byProjectId = new Map<string, CanonicalTarget>();
  let canonicalTeamId: string | undefined;
  for (const target of canonicalTargets) {
    const sameName = byProjectName.get(target.projectName);
    if (sameName !== undefined) {
      report(
        VERCEL_IDENTITY_PATHS.targetsYaml,
        target.targetId,
        `duplicate projectName '${target.projectName}' (also declared by '${sameName.targetId}')`
      );
    } else {
      byProjectName.set(target.projectName, target);
    }
    const sameId = byProjectId.get(target.projectId);
    if (sameId !== undefined) {
      report(
        VERCEL_IDENTITY_PATHS.targetsYaml,
        target.targetId,
        `duplicate projectId '${target.projectId}' (also declared by '${sameId.targetId}')`
      );
    } else {
      byProjectId.set(target.projectId, target);
    }
    if (target.teamId !== undefined) {
      if (canonicalTeamId === undefined) {
        canonicalTeamId = target.teamId;
      } else if (target.teamId !== canonicalTeamId) {
        report(
          VERCEL_IDENTITY_PATHS.targetsYaml,
          target.targetId,
          `teamId '${target.teamId}' disagrees with canonical teamId '${canonicalTeamId}'`
        );
      }
    }
  }

  let githubDocument: unknown;
  try {
    githubDocument = parseYaml(surface.githubYaml);
  } catch {
    report(VERCEL_IDENTITY_PATHS.githubYaml, 'vars', 'failed to parse YAML');
    githubDocument = undefined;
  }
  if (githubDocument !== undefined) {
    const varsRecord =
      isRecord(githubDocument) && isRecord(githubDocument.vars) ? githubDocument.vars : {};
    const productionValue = (key: string): string | undefined => {
      const entry = varsRecord[key];
      if (!isRecord(entry)) return undefined;
      return typeof entry.production === 'string' ? entry.production : undefined;
    };
    if (canonicalTeamId !== undefined) {
      const orgId = productionValue('VERCEL_ORG_ID');
      if (orgId === undefined) {
        report(
          VERCEL_IDENTITY_PATHS.githubYaml,
          'VERCEL_ORG_ID',
          `missing VERCEL_ORG_ID; expected '${canonicalTeamId}'`
        );
      } else if (orgId !== canonicalTeamId) {
        report(
          VERCEL_IDENTITY_PATHS.githubYaml,
          'VERCEL_ORG_ID',
          `VERCEL_ORG_ID '${orgId}' does not match canonical teamId '${canonicalTeamId}'`
        );
      }
    }
    for (const target of canonicalTargets) {
      const varKey = `VERCEL_PROJECT_ID_${vercelProjectVarSuffix(target.projectName)}`;
      const value = productionValue(varKey);
      if (value === undefined) {
        report(
          VERCEL_IDENTITY_PATHS.githubYaml,
          varKey,
          `missing ${varKey} for Vercel target '${target.targetId}' (${target.projectName})`
        );
      } else if (value !== target.projectId) {
        report(
          VERCEL_IDENTITY_PATHS.githubYaml,
          varKey,
          `${varKey} '${value}' does not match canonical projectId '${target.projectId}' for '${target.targetId}'`
        );
      }
    }
  }

  for (const [file, source] of Object.entries(surface.stsPolicies).sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    let policyDocument: unknown;
    try {
      policyDocument = parseYaml(source);
    } catch {
      report(policyFilePath(file), 'policy', 'failed to parse YAML');
      continue;
    }
    if (
      !isRecord(policyDocument) ||
      !isRecord(policyDocument.identity) ||
      policyDocument.identity.kind !== 'vercel-oidc'
    ) {
      continue;
    }
    const identity = policyDocument.identity;
    const workload =
      typeof policyDocument.workload === 'string'
        ? policyDocument.workload
        : file.replace(/\.ya?ml$/, '');
    const teamSlug = identity.teamSlug;
    const teamId = identity.teamId;
    const projectId = identity.projectId;
    const projectName = identity.projectName;
    if (
      typeof teamSlug !== 'string' ||
      typeof teamId !== 'string' ||
      typeof projectId !== 'string' ||
      typeof projectName !== 'string'
    ) {
      report(
        policyFilePath(file),
        workload,
        'vercel-oidc identity requires string teamSlug, teamId, projectId, and projectName'
      );
      continue;
    }
    const workloadTargets = canonicalTargetsForWorkload(canonicalTargets, workload);
    const matchingTargets =
      workloadTargets.length > 0
        ? workloadTargets
        : canonicalTargets.filter(
            target => target.projectName === projectName || target.projectId === projectId
          );
    for (const target of matchingTargets) {
      if (teamSlug !== CANONICAL_VERCEL_TEAM_SLUG) {
        report(
          policyFilePath(file),
          target.targetId,
          `STS policy '${workload}' teamSlug '${teamSlug}' does not match canonical '${CANONICAL_VERCEL_TEAM_SLUG}'`
        );
      }
      if (projectName !== target.projectName) {
        report(
          policyFilePath(file),
          target.targetId,
          `STS policy '${workload}' projectName '${projectName}' does not match target '${target.projectName}'`
        );
      }
      if (projectId !== target.projectId) {
        report(
          policyFilePath(file),
          target.targetId,
          `STS policy '${workload}' projectId '${projectId}' does not match target '${target.projectId}'`
        );
      }
      const expectedTeamId =
        target.teamId ?? (teamSlug === CANONICAL_VERCEL_TEAM_SLUG ? canonicalTeamId : undefined);
      if (expectedTeamId !== undefined && teamId !== expectedTeamId) {
        report(
          policyFilePath(file),
          target.targetId,
          `STS policy '${workload}' teamId '${teamId}' does not match canonical '${expectedTeamId}'`
        );
      }
    }
    if (matchingTargets.length === 0) {
      if (teamSlug !== CANONICAL_VERCEL_TEAM_SLUG) {
        report(
          policyFilePath(file),
          workload,
          `STS policy '${workload}' teamSlug '${teamSlug}' does not match canonical '${CANONICAL_VERCEL_TEAM_SLUG}'`
        );
      }
      if (
        teamSlug === CANONICAL_VERCEL_TEAM_SLUG &&
        canonicalTeamId !== undefined &&
        teamId !== canonicalTeamId
      ) {
        report(
          policyFilePath(file),
          workload,
          `STS policy '${workload}' teamId '${teamId}' does not match canonical '${canonicalTeamId}'`
        );
      }
    }
  }

  const checkPinnedTeamIds = (file: string, source: string, subject: string): void => {
    if (canonicalTeamId === undefined) return;
    const matches = [...source.matchAll(/\bteam_[A-Za-z0-9_-]+\b/g)].map(match => match[0]);
    if (matches.length === 0) {
      report(file, subject, `no pinned teamId found; expected '${canonicalTeamId}'`);
      return;
    }
    for (const teamId of new Set(matches)) {
      if (teamId !== canonicalTeamId) {
        report(
          file,
          subject,
          `pinned teamId '${teamId}' does not match canonical '${canonicalTeamId}'`
        );
      }
    }
  };

  checkPinnedTeamIds(
    VERCEL_IDENTITY_PATHS.vercelOidcAction,
    surface.vercelOidcAction,
    'team-id default'
  );
  checkPinnedTeamIds(
    VERCEL_IDENTITY_PATHS.promoteWorkflow,
    surface.promoteWorkflow,
    'teamId query parameter'
  );

  const checkConst = (
    file: string,
    source: string,
    name: string,
    expected: string | undefined
  ): void => {
    if (expected === undefined) return;
    const actual = extractConst(source, name);
    if (actual === undefined) {
      report(file, name, `missing ${name}; expected '${expected}'`);
    } else if (actual !== expected) {
      report(file, name, `${name} '${actual}' does not match canonical '${expected}'`);
    }
  };

  const kiloAppTarget = canonicalTargets.find(target => target.projectName === 'kilocode-app');
  if (canonicalTeamId !== undefined) {
    checkConst(
      VERCEL_IDENTITY_PATHS.permissionPolicyEtagScript,
      surface.permissionPolicyEtagScript,
      'VERCEL_TEAM_ID',
      canonicalTeamId
    );
    checkConst(
      VERCEL_IDENTITY_PATHS.internalReadProxyVercel,
      surface.internalReadProxyVercel,
      'VERCEL_TEAM_ID',
      canonicalTeamId
    );
  }
  if (kiloAppTarget !== undefined) {
    checkConst(
      VERCEL_IDENTITY_PATHS.permissionPolicyEtagScript,
      surface.permissionPolicyEtagScript,
      'VERCEL_PROJECT_ID',
      kiloAppTarget.projectId
    );
    const optionalProjectId = extractConst(surface.internalReadProxyVercel, 'VERCEL_PROJECT_ID');
    if (optionalProjectId !== undefined && optionalProjectId !== kiloAppTarget.projectId) {
      report(
        VERCEL_IDENTITY_PATHS.internalReadProxyVercel,
        'VERCEL_PROJECT_ID',
        `VERCEL_PROJECT_ID '${optionalProjectId}' does not match canonical '${kiloAppTarget.projectId}'`
      );
    }
  }

  return violations;
}

export function validateLiveRepoVercelIdentities(): VercelIdentityViolation[] {
  return validateVercelIdentities(readVercelIdentitySurface());
}
