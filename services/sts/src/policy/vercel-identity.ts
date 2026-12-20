/**
 * Cross-file Vercel identity validation for the shipped policy files.
 *
 * `config/env/targets.yaml` is the canonical Vercel target registry. The same team and project
 * identifiers are also written into the STS policies, the GitHub variable manifest, the Vercel
 * OIDC token action, and CI workflows. This module checks those copies against the registry so
 * none of them can drift without failing the predeploy policy suite.
 */

const TEAM_ID_PATTERN = /^team_[A-Za-z0-9]{1,64}$/;
const PROJECT_ID_PATTERN = /^prj_[A-Za-z0-9]{1,64}$/;
const PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const IDENTIFIER_PATTERN = /\b(?:team|prj)_[A-Za-z0-9]{4,64}\b/g;

/** GitHub variable names that point at a registered Vercel project, keyed to its projectName. */
export const GITHUB_VERCEL_PROJECT_ENV_VARS = {
  VERCEL_PROJECT_ID_APP: 'kilocode-app',
  VERCEL_PROJECT_ID_AI_GATEWAY: 'kilocode-ai-gateway',
  VERCEL_PROJECT_ID_AI_GATEWAY_SECURE_PROXY: 'kilocode-ai-gateway-secure-proxy',
} as const;

export type VercelRegistryTarget = {
  id: string;
  projectName: string;
  projectId: string;
  teamId: string;
};

export type VercelPolicyIdentity = {
  file: string;
  teamId: string;
  projectId: string;
  projectName: string;
};

export type VercelIdentityValidationInput = {
  targets: readonly VercelRegistryTarget[];
  policies: readonly VercelPolicyIdentity[];
  githubEnvProduction: Readonly<Record<string, string | undefined>>;
  actionDefaultTeamId: string | undefined;
  workflowIdentifiers: readonly { file: string; identifier: string }[];
};

/** Every hardcoded Vercel team/project identifier in a workflow or action source. */
export function findVercelIdentifiers(source: string): string[] {
  return [...source.matchAll(IDENTIFIER_PATTERN)].map(match => match[0]);
}

/** Returns every cross-file Vercel identity problem found in the provided repository sources. */
export function vercelIdentityProblems(input: VercelIdentityValidationInput): string[] {
  const problems: string[] = [];
  if (input.targets.length === 0) {
    problems.push('target registry declares no vercel targets');
  }

  const byName = new Map<string, VercelRegistryTarget>();
  const byProjectId = new Map<string, VercelRegistryTarget>();
  const teamIds = new Set<string>();
  for (const target of input.targets) {
    if (target.id !== `vercel:${target.projectName}`) {
      problems.push(
        `target registry id ${target.id} must be vercel:<projectName> (expected vercel:${target.projectName})`
      );
    }
    if (!TEAM_ID_PATTERN.test(target.teamId)) {
      problems.push(`target registry ${target.id} has an invalid teamId: ${target.teamId}`);
    }
    if (!PROJECT_ID_PATTERN.test(target.projectId)) {
      problems.push(`target registry ${target.id} has an invalid projectId: ${target.projectId}`);
    }
    if (!PROJECT_NAME_PATTERN.test(target.projectName)) {
      problems.push(
        `target registry ${target.id} has an invalid projectName: ${target.projectName}`
      );
    }
    teamIds.add(target.teamId);
    const sameName = byName.get(target.projectName);
    if (sameName !== undefined) {
      problems.push(
        `target registry duplicates projectName ${target.projectName} in ${sameName.id} and ${target.id}`
      );
    } else {
      byName.set(target.projectName, target);
    }
    const sameProjectId = byProjectId.get(target.projectId);
    if (sameProjectId !== undefined) {
      problems.push(
        `target registry duplicates projectId ${target.projectId} in ${sameProjectId.id} and ${target.id}`
      );
    } else {
      byProjectId.set(target.projectId, target);
    }
  }
  if (teamIds.size > 1) {
    problems.push(
      `target registry vercel targets must share one teamId, found ${[...teamIds].sort().join(', ')}`
    );
  }
  const registryTeamId = input.targets[0]?.teamId;

  const policyProjectIds = new Map<string, string>();
  const policyProjectNames = new Map<string, string>();
  for (const policy of input.policies) {
    if (registryTeamId !== undefined && policy.teamId !== registryTeamId) {
      problems.push(
        `${policy.file}: vercel policy teamId ${policy.teamId} does not match registry teamId ${registryTeamId}`
      );
    }
    const targetByName = byName.get(policy.projectName);
    if (targetByName !== undefined && targetByName.projectId !== policy.projectId) {
      problems.push(
        `${policy.file}: projectName ${policy.projectName} is registered with projectId ${targetByName.projectId}, not ${policy.projectId}`
      );
    }
    const targetById = byProjectId.get(policy.projectId);
    if (targetById !== undefined && targetById.projectName !== policy.projectName) {
      problems.push(
        `${policy.file}: projectId ${policy.projectId} is registered as ${targetById.projectName}, not ${policy.projectName}`
      );
    }
    const sameProjectIdFile = policyProjectIds.get(policy.projectId);
    if (sameProjectIdFile !== undefined) {
      problems.push(
        `${policy.file}: shares Vercel projectId ${policy.projectId} with ${sameProjectIdFile}`
      );
    } else {
      policyProjectIds.set(policy.projectId, policy.file);
    }
    const sameProjectNameFile = policyProjectNames.get(policy.projectName);
    if (sameProjectNameFile !== undefined) {
      problems.push(
        `${policy.file}: shares Vercel projectName ${policy.projectName} with ${sameProjectNameFile}`
      );
    } else {
      policyProjectNames.set(policy.projectName, policy.file);
    }
  }

  if (registryTeamId !== undefined) {
    const actualTeamId = input.githubEnvProduction.VERCEL_ORG_ID;
    if (actualTeamId !== registryTeamId) {
      problems.push(
        `config/env/github.yaml VERCEL_ORG_ID production ${actualTeamId ?? '(missing)'} does not match registry teamId ${registryTeamId}`
      );
    }
  }
  for (const [variable, projectName] of Object.entries(GITHUB_VERCEL_PROJECT_ENV_VARS)) {
    const target = byName.get(projectName);
    if (target === undefined) {
      problems.push(`target registry has no vercel target ${projectName} required by ${variable}`);
      continue;
    }
    const actual = input.githubEnvProduction[variable];
    if (actual !== target.projectId) {
      problems.push(
        `config/env/github.yaml ${variable} production ${actual ?? '(missing)'} does not match registry projectId ${target.projectId} for ${projectName}`
      );
    }
  }

  if (registryTeamId !== undefined && input.actionDefaultTeamId !== registryTeamId) {
    problems.push(
      `.github/actions/vercel-oidc-token/action.yml team-id default ${input.actionDefaultTeamId ?? '(missing)'} does not match registry teamId ${registryTeamId}`
    );
  }

  const allowedIdentifiers = new Set<string>();
  if (registryTeamId !== undefined) allowedIdentifiers.add(registryTeamId);
  for (const target of input.targets) allowedIdentifiers.add(target.projectId);
  for (const policy of input.policies) allowedIdentifiers.add(policy.projectId);
  for (const { file, identifier } of input.workflowIdentifiers) {
    if (!allowedIdentifiers.has(identifier)) {
      problems.push(
        `.github/workflows/${file}: hardcoded ${identifier} is not the registry teamId or a registered/policy projectId`
      );
    }
  }

  return problems;
}
