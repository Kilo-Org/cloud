import { describe, expect, it } from 'vitest';
import {
  VERCEL_IDENTITY_PATHS,
  validateVercelIdentities,
  type VercelIdentitySurface,
} from './vercel-identities';

const TEAM_ID = 'team_fixture123';
const OTHER_TEAM_ID = 'team_drifted1';
const APP_PROJECT_ID = 'prj_appFixture';
const OTHER_PROJECT_ID = 'prj_drifted1';
const GATEWAY_PROJECT_ID = 'prj_gatewayFixture';

function fixtureSurface(): VercelIdentitySurface {
  return {
    targetsYaml: `
visibility: public
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
  vercel:kilocode-app:
    kind: vercel
    projectName: kilocode-app
    projectId: ${APP_PROJECT_ID}
    teamId: ${TEAM_ID}
  vercel:kilocode-ai-gateway:
    kind: vercel
    projectName: kilocode-ai-gateway
    projectId: ${GATEWAY_PROJECT_ID}
    teamId: ${TEAM_ID}
`,
    githubYaml: `
vars:
  VERCEL_ORG_ID:
    production: ${TEAM_ID}
  VERCEL_PROJECT_ID_APP:
    production: ${APP_PROJECT_ID}
  VERCEL_PROJECT_ID_AI_GATEWAY:
    production: ${GATEWAY_PROJECT_ID}
  VERCEL_PROJECT_ID_GLOBAL_APP:
    production: prj_unrelatedProject
`,
    stsPolicies: {
      'web.yaml': `
workload: web
environments: [production]
identity:
  kind: vercel-oidc
  teamSlug: kilocode
  teamId: ${TEAM_ID}
  projectId: ${APP_PROJECT_ID}
  projectName: kilocode-app
secrets: []
`,
      'ai-gateway.yaml': `
workload: ai-gateway
environments: [production]
identity:
  kind: vercel-oidc
  teamSlug: kilocode
  teamId: ${TEAM_ID}
  projectId: ${GATEWAY_PROJECT_ID}
  projectName: kilocode-ai-gateway
secrets: []
`,
      'kilocode-landing.yaml': `
workload: kilocode-landing
environments: [production]
identity:
  kind: vercel-oidc
  teamSlug: kilocode
  teamId: ${TEAM_ID}
  projectId: prj_landingFixture
  projectName: kilocode-landing
secrets: []
`,
    },
    vercelOidcAction: `
inputs:
  team-id:
    default: '${TEAM_ID}'
`,
    promoteWorkflow: `
run: curl --url "https://api.vercel.com/v13/deployments/host?teamId=${TEAM_ID}"
`,
    permissionPolicyEtagScript: `
const VERCEL_TEAM_ID = '${TEAM_ID}';
const VERCEL_PROJECT_ID = '${APP_PROJECT_ID}';
`,
    internalReadProxyVercel: `
const VERCEL_TEAM_ID = '${TEAM_ID}';
`,
  };
}

describe('validateVercelIdentities', () => {
  it('accepts a consistent fixture across every surface', () => {
    expect(validateVercelIdentities(fixtureSurface())).toEqual([]);
  });

  it('flags a drifted GitHub VERCEL_ORG_ID', () => {
    const surface = fixtureSurface();
    surface.githubYaml = surface.githubYaml.replace(
      `VERCEL_ORG_ID:\n    production: ${TEAM_ID}`,
      `VERCEL_ORG_ID:\n    production: ${OTHER_TEAM_ID}`
    );
    expect(validateVercelIdentities(surface)).toContainEqual(
      expect.objectContaining({
        file: VERCEL_IDENTITY_PATHS.githubYaml,
        subject: 'VERCEL_ORG_ID',
      })
    );
  });

  it('flags a drifted GitHub VERCEL_PROJECT_ID_* entry', () => {
    const surface = fixtureSurface();
    surface.githubYaml = surface.githubYaml.replace(
      `VERCEL_PROJECT_ID_APP:\n    production: ${APP_PROJECT_ID}`,
      `VERCEL_PROJECT_ID_APP:\n    production: ${OTHER_PROJECT_ID}`
    );
    expect(validateVercelIdentities(surface)).toContainEqual(
      expect.objectContaining({
        file: VERCEL_IDENTITY_PATHS.githubYaml,
        subject: 'VERCEL_PROJECT_ID_APP',
      })
    );
  });

  it('flags a missing GitHub variable corresponding to a Vercel target', () => {
    const surface = fixtureSurface();
    surface.githubYaml = surface.githubYaml.replace(
      `  VERCEL_PROJECT_ID_AI_GATEWAY:\n    production: ${GATEWAY_PROJECT_ID}\n`,
      ''
    );
    expect(validateVercelIdentities(surface)).toContainEqual(
      expect.objectContaining({
        file: VERCEL_IDENTITY_PATHS.githubYaml,
        subject: 'VERCEL_PROJECT_ID_AI_GATEWAY',
      })
    );
  });

  it.each([
    ['projectId', `projectId: ${APP_PROJECT_ID}`, `projectId: ${OTHER_PROJECT_ID}`],
    ['projectName', 'projectName: kilocode-app', 'projectName: kilocode-other'],
    ['teamId', `teamId: ${TEAM_ID}`, `teamId: ${OTHER_TEAM_ID}`],
  ])('flags a drifted STS policy %s', (_field, original, drifted) => {
    const surface = fixtureSurface();
    surface.stsPolicies['web.yaml'] = (surface.stsPolicies['web.yaml'] ?? '').replace(
      original,
      drifted
    );
    expect(validateVercelIdentities(surface)).toContainEqual(
      expect.objectContaining({
        file: 'services/sts/policy/web.yaml',
        subject: 'vercel:kilocode-app',
      })
    );
  });

  it('flags both project identifiers drifting on a managed STS workload', () => {
    const surface = fixtureSurface();
    surface.stsPolicies['web.yaml'] = (surface.stsPolicies['web.yaml'] ?? '')
      .replace(`projectId: ${APP_PROJECT_ID}`, `projectId: ${OTHER_PROJECT_ID}`)
      .replace('projectName: kilocode-app', 'projectName: kilocode-other');
    const violations = validateVercelIdentities(surface);
    expect(violations).toContainEqual(
      expect.objectContaining({
        file: 'services/sts/policy/web.yaml',
        subject: 'vercel:kilocode-app',
        message: expect.stringContaining("projectName 'kilocode-other'"),
      })
    );
    expect(violations).toContainEqual(
      expect.objectContaining({
        file: 'services/sts/policy/web.yaml',
        subject: 'vercel:kilocode-app',
        message: expect.stringContaining(`projectId '${OTHER_PROJECT_ID}'`),
      })
    );
  });

  it('flags a managed STS policy whose teamSlug drifts from kilocode', () => {
    const surface = fixtureSurface();
    surface.stsPolicies['web.yaml'] = (surface.stsPolicies['web.yaml'] ?? '').replace(
      'teamSlug: kilocode',
      'teamSlug: other-team'
    );
    expect(validateVercelIdentities(surface)).toContainEqual(
      expect.objectContaining({
        file: 'services/sts/policy/web.yaml',
        subject: 'vercel:kilocode-app',
        message: expect.stringContaining('other-team'),
      })
    );
  });

  it('flags a kilocode teamSlug STS policy whose teamId drifts from canonical', () => {
    const surface = fixtureSurface();
    surface.stsPolicies['kilocode-landing.yaml'] = (
      surface.stsPolicies['kilocode-landing.yaml'] ?? ''
    ).replace(`teamId: ${TEAM_ID}`, `teamId: ${OTHER_TEAM_ID}`);
    expect(validateVercelIdentities(surface)).toContainEqual(
      expect.objectContaining({
        file: 'services/sts/policy/kilocode-landing.yaml',
        subject: 'kilocode-landing',
      })
    );
  });

  it('flags drifted pinned identifiers in composite action and workflow', () => {
    const surface = fixtureSurface();
    surface.vercelOidcAction = surface.vercelOidcAction.replace(TEAM_ID, OTHER_TEAM_ID);
    surface.promoteWorkflow = surface.promoteWorkflow.replace(TEAM_ID, OTHER_TEAM_ID);
    const violations = validateVercelIdentities(surface);
    expect(violations).toContainEqual(
      expect.objectContaining({ file: VERCEL_IDENTITY_PATHS.vercelOidcAction })
    );
    expect(violations).toContainEqual(
      expect.objectContaining({ file: VERCEL_IDENTITY_PATHS.promoteWorkflow })
    );
  });

  it.each([
    [
      'VERCEL_TEAM_ID',
      `const VERCEL_TEAM_ID = '${TEAM_ID}';`,
      `const VERCEL_TEAM_ID = '${OTHER_TEAM_ID}';`,
    ],
    [
      'VERCEL_PROJECT_ID',
      `const VERCEL_PROJECT_ID = '${APP_PROJECT_ID}';`,
      `const VERCEL_PROJECT_ID = '${OTHER_PROJECT_ID}';`,
    ],
  ])('flags a drifted %s in check-permission-policy-etag.mjs', (subject, original, drifted) => {
    const surface = fixtureSurface();
    surface.permissionPolicyEtagScript = surface.permissionPolicyEtagScript.replace(
      original,
      drifted
    );
    expect(validateVercelIdentities(surface)).toContainEqual(
      expect.objectContaining({
        file: VERCEL_IDENTITY_PATHS.permissionPolicyEtagScript,
        subject,
      })
    );
  });

  it('flags a drifted VERCEL_TEAM_ID in internal-read-proxy billing', () => {
    const surface = fixtureSurface();
    surface.internalReadProxyVercel = surface.internalReadProxyVercel.replace(
      `const VERCEL_TEAM_ID = '${TEAM_ID}';`,
      `const VERCEL_TEAM_ID = '${OTHER_TEAM_ID}';`
    );
    expect(validateVercelIdentities(surface)).toContainEqual(
      expect.objectContaining({
        file: VERCEL_IDENTITY_PATHS.internalReadProxyVercel,
        subject: 'VERCEL_TEAM_ID',
      })
    );
  });

  it('flags inconsistent canonical registry entries in targets.yaml', () => {
    const surface = fixtureSurface();
    surface.targetsYaml = surface.targetsYaml.replace(
      `projectId: ${GATEWAY_PROJECT_ID}\n    teamId: ${TEAM_ID}`,
      `projectId: ${GATEWAY_PROJECT_ID}\n    teamId: ${OTHER_TEAM_ID}`
    );
    expect(validateVercelIdentities(surface)).toContainEqual(
      expect.objectContaining({
        file: VERCEL_IDENTITY_PATHS.targetsYaml,
        subject: 'vercel:kilocode-ai-gateway',
      })
    );
  });
});
