import type { SessionCredentialGrant } from '../sandbox-control/session-credentials.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';

export const time = 1_800_000_000_000;
export const logicalId = 'sbx-logical';
export function grant(
  purpose: 'github' | 'gitlab' | 'bitbucket' = 'github'
): SessionCredentialGrant {
  const prefix = { github: 'kgh2', gitlab: 'kgl2', bitbucket: 'kbb1' }[purpose];
  const gitUrl =
    purpose === 'github'
      ? 'https://github.com/acme/repo.git'
      : purpose === 'gitlab'
        ? 'https://gitlab.example:8443/gitlab/acme/repo.git'
        : 'https://bitbucket.org/acme/repo.git';
  return {
    version: 1,
    scopeId: 'scope-test',
    sandboxId: logicalId,
    provider: 'aws-ec2',
    userId: 'user-test',
    orgId: 'org-test',
    directory: '/workspace/test',
    outboundContainerId: 'allocation-binding',
    preparedAt: time - 1000,
    expiresAt: time + 3600_000,
    members: [{ sessionId: 'workspace-test', kiloSessionId: 'ses-test' }],
    repository:
      purpose === 'github'
        ? {
            type: 'github',
            repo: 'acme/repo',
            authentication: 'managed',
            allowUserAuthorization: true,
          }
        : purpose === 'gitlab'
          ? { type: 'gitlab', url: gitUrl }
          : {
              type: 'bitbucket',
              url: gitUrl,
              workspaceUuid: 'workspace-uuid',
              repositoryUuid: 'repository-uuid',
            },
    scm: {
      purpose,
      gitUrl,
      alias: createControlPlaneCredential(logicalId, purpose),
      capability: {
        credential: `${prefix}.synthetic`,
        outboundContainerId: 'allocation-binding',
        issuedAt: time - 1000,
        expiresAt: time + 300_000,
      },
      ...(purpose === 'gitlab'
        ? {
            gitlab: {
              instanceOrigin: 'https://gitlab.example:8443/gitlab',
              instanceHost: 'gitlab.example:8443',
              projectPath: 'acme/repo',
              integrationId: 'integration-test',
              authType: 'oauth',
              identity: { accountId: 'account-test', accountLogin: 'account-test' },
              glabIsOAuth2: true,
            },
          }
        : {}),
    },
    kilo: {
      token: 'eyJhbGciOiJub25lIn0.eyJydW50aW1lQXV0aG9yaXphdGlvbiI6eyJpZCI6InJhXzEifX0.c2ln',
      targets: {
        backendBaseUrl: 'https://backend.test',
        providerBaseUrl: 'https://gateway.test',
        sessionIngestBaseUrl: 'https://ingest.test',
      },
      capabilities: {},
      runtimeProxy: {
        targets: {
          backendBaseUrl: 'https://worker.test',
          providerBaseUrl: 'https://worker.test',
          sessionIngestBaseUrl: 'https://worker.test',
        },
        members: [],
      },
    },
  };
}
