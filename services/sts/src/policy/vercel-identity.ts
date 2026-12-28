/**
 * Cross-file Vercel identity validation for the shipped policy files.
 *
 * `config/env/targets.yaml` is the canonical Vercel target registry. The same team and project
 * identifiers are also written into the STS policies, the GitHub variable manifest, the Vercel
 * OIDC token action, and CI workflows. This module checks those copies against the registry so
 * none of them can drift without failing the predeploy policy suite.
 *
 * Policies for Vercel projects that env-config does not manage (for example `kilocode-landing`
 * and `community-contributions-dashboard`) are intentionally absent from the registry. They are
 * still checked for teamId agreement and unique project identity, but they are exempt from
 * registry matching and their projectIds are not whitelisted for hardcoded workflow identifiers.
 */

import {
  VERCEL_ID_BODY_PATTERN,
  VERCEL_PROJECT_ID_PATTERN,
  VERCEL_PROJECT_NAME_PATTERN,
  VERCEL_TEAM_ID_PATTERN,
} from './schema';

const IDENTIFIER_PATTERN = new RegExp(`\\b(?:team|prj)_${VERCEL_ID_BODY_PATTERN}\\b`, 'g');

/** GitHub variable names that point at a registered Vercel project, keyed to its projectName. */
export const GITHUB_VERCEL_PROJECT_ENV_VARS = {
  VERCEL_PROJECT_ID_APP: 'kilocode-app',
  VERCEL_PROJECT_ID_AI_GATEWAY: 'kilocode-ai-gateway',
  VERCEL_PROJECT_ID_AI_GATEWAY_SECURE_PROXY: 'kilocode-ai-gateway-secure-proxy',
} as const;

/**
 * Legacy GitHub variable names that point at Vercel projects without a `config/env/targets.yaml`
 * entry. Those projects are not managed by env-config, so their ids are pinned here instead of
 * registered as reconcile targets; every `VERCEL_PROJECT_ID*` key in `config/env/github.yaml`
 * must still appear in the map above or this one.
 */
const LEGACY_GITHUB_VERCEL_PROJECT_IDS = {
  VERCEL_PROJECT_ID: 'prj_iGmNl2t9tMQbxzsO6beeTn4LLIwg',
  VERCEL_PROJECT_ID_GLOBAL_APP: 'prj_6fLUNUuIEpERH9Al1V4U17SdHAnK',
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
    if (!VERCEL_TEAM_ID_PATTERN.test(target.teamId)) {
      problems.push(`target registry ${target.id} has an invalid teamId: ${target.teamId}`);
    }
    if (!VERCEL_PROJECT_ID_PATTERN.test(target.projectId)) {
      problems.push(`target registry ${target.id} has an invalid projectId: ${target.projectId}`);
    }
    if (!VERCEL_PROJECT_NAME_PATTERN.test(target.projectName)) {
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

  // Policies outside the registry are still checked for teamId and unique identity below, but
  // they are exempt from target matching and do not contribute to allowedIdentifiers.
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
  const coveredProjectEnvVars = new Set<string>([
    ...Object.keys(GITHUB_VERCEL_PROJECT_ENV_VARS),
    ...Object.keys(LEGACY_GITHUB_VERCEL_PROJECT_IDS),
  ]);
  for (const variable of Object.keys(input.githubEnvProduction)) {
    if (/^VERCEL_PROJECT_ID/.test(variable) && !coveredProjectEnvVars.has(variable)) {
      problems.push(
        `config/env/github.yaml declares ${variable}, which is not covered by the Vercel project variable map`
      );
    }
  }
  for (const [variable, expected] of Object.entries(LEGACY_GITHUB_VERCEL_PROJECT_IDS)) {
    const actual = input.githubEnvProduction[variable];
    if (actual !== expected) {
      problems.push(
        `config/env/github.yaml ${variable} production ${actual ?? '(missing)'} does not match pinned legacy projectId ${expected}`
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
  for (const { file, identifier } of input.workflowIdentifiers) {
    if (!allowedIdentifiers.has(identifier)) {
      problems.push(
        `.github/workflows/${file}: hardcoded ${identifier} is not the registry teamId or a registered projectId`
      );
    }
  }

  return problems;
}
