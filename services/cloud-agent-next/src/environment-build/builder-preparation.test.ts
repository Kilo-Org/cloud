import { describe, expect, it, vi } from 'vitest';
import { EC2_TEST_CONFIG } from '../../test/fixtures/aws-ec2.js';
import { ByocAwsProviderError } from '../byoc/aws-errors.js';
import { ScmCapabilityIssueError } from '../scm-broker/failure.js';
import { awsEc2FilesystemBase } from '../byoc/aws-ec2-provider.js';
import { EnvironmentMemberCredentialError } from '../sandbox-control/session-credential-members.js';
import {
  BuildInactiveError,
  BuildRepositoryUnsupportedError,
  BuilderStateInvalidError,
  BuilderTargetMismatchError,
} from './builder-errors.js';
import { createBuilderPreparation, type BuildScmServices } from './builder-preparation.js';
import type { BuildInputRecord, BuildRow } from './store.js';

const credentialId = '11111111-1111-4111-8111-111111111111';
const input: BuildInputRecord = {
  reference: {
    environmentId: '22222222-2222-4222-8222-222222222222',
    owner: { type: 'organization', id: '55555555-5555-4555-8555-555555555555' },
    configurationRevision: 1,
    repository: { platform: 'github', repoFullName: 'acme/widgets' },
  },
  repoFullName: 'acme/widgets',
  commands: [],
  plainVars: {},
  target: {
    provider: 'aws-ec2',
    instance: 'aws-ec2-8g',
    credentialId,
    baseImage: awsEc2FilesystemBase(credentialId, EC2_TEST_CONFIG),
  },
};
const build = {
  id: '33333333-3333-4333-8333-333333333333',
  input: JSON.stringify(input),
  allocation_id: '44444444-4444-4444-8444-444444444444',
  actor_user_id: 'user-1',
  encrypted_secrets: null,
  deadline_at: 2_000_000,
} as BuildRow;

function prepareWith(error: Error) {
  return createBuilderPreparation({
    decryptSecrets: () => ({}),
    scm: {
      'aws-ec2': {
        input: async () => {
          throw error;
        },
        retireScm: () => {},
        assertReady: () => {},
      },
    },
  }).prepareInput(build);
}

describe('AWS builder input preparation', () => {
  it.each([new BuilderStateInvalidError(), new BuilderTargetMismatchError()])(
    'fails the build once for permanent state error $name',
    async error => {
      await expect(prepareWith(error)).resolves.toEqual({
        refused: 'input_unavailable',
        detail: error.message,
      });
    }
  );

  it.each([
    new ByocAwsProviderError('byoc_aws_not_ready'),
    new ScmCapabilityIssueError('github', 'service_unavailable'),
  ])('keeps transient error $name retryable', async error => {
    await expect(prepareWith(error)).resolves.toEqual({ refused: 'unavailable' });
  });

  it('refuses a denied repository and an inactive build specifically', async () => {
    await expect(
      prepareWith(new ScmCapabilityIssueError('github', 'repository_not_installed'))
    ).resolves.toEqual({ refused: 'repository_unauthorized' });
    await expect(prepareWith(new BuildInactiveError())).resolves.toEqual({ refused: 'gone' });
  });

  it('fails the build once for a GitLab instance the broker cannot serve', async () => {
    await expect(
      prepareWith(new ScmCapabilityIssueError('gitlab', 'unsupported_gitlab_instance'))
    ).resolves.toEqual({
      refused: 'input_unavailable',
      detail: 'The GitLab instance is not supported',
    });
  });

  it('fails the build once for a GitLab repository URL the broker cannot parse', async () => {
    const refusal = {
      refused: 'input_unavailable',
      detail: 'The GitLab repository URL is not supported',
    };
    const error = () => new ScmCapabilityIssueError('gitlab', 'invalid_gitlab_url');
    await expect(prepareWith(error())).resolves.toEqual(refusal);
    await expect(
      prepareWith(new EnvironmentMemberCredentialError('team/repo', { cause: error() }))
    ).resolves.toEqual(refusal);
  });

  it('classifies an additional repository failure by its cause', async () => {
    const member = (cause: unknown) =>
      new EnvironmentMemberCredentialError('acme/other', { cause });
    await expect(
      prepareWith(member(new ScmCapabilityIssueError('github', 'repository_not_installed')))
    ).resolves.toEqual({ refused: 'repository_unauthorized' });
    await expect(prepareWith(member(new BuildRepositoryUnsupportedError()))).resolves.toEqual({
      refused: 'input_unavailable',
      detail: new BuildRepositoryUnsupportedError().message,
    });
  });

  it('retries a build whose repository has more than one eligible GitHub installation', async () => {
    const ambiguous = new ScmCapabilityIssueError(
      'github',
      'no_installation_found',
      'ambiguous_eligible_installations'
    );
    await expect(prepareWith(ambiguous)).resolves.toEqual({ refused: 'unavailable' });
    await expect(
      prepareWith(new EnvironmentMemberCredentialError('acme/other', { cause: ambiguous }))
    ).resolves.toEqual({ refused: 'unavailable' });
  });

  it('prefers a final repository failure over an earlier retryable one', async () => {
    const members = (...causes: unknown[]) =>
      new AggregateError(
        causes.map(
          (cause, index) => new EnvironmentMemberCredentialError(`acme/repo-${index}`, { cause })
        )
      );
    const transient = new ScmCapabilityIssueError('github', 'synthetic_outage');
    await expect(
      prepareWith(members(transient, new ScmCapabilityIssueError('gitlab', 'invalid_gitlab_url')))
    ).resolves.toEqual({
      refused: 'input_unavailable',
      detail: 'The GitLab repository URL is not supported',
    });
    await expect(
      prepareWith(
        members(transient, new ScmCapabilityIssueError('github', 'repository_not_installed'))
      )
    ).resolves.toEqual({ refused: 'repository_unauthorized' });
    await expect(prepareWith(members(transient, new BuildInactiveError()))).resolves.toEqual({
      refused: 'gone',
    });
    await expect(prepareWith(members(transient, transient))).resolves.toEqual({
      refused: 'unavailable',
    });
  });
});

describe('builder repository authority on every provider', () => {
  const { target: _target, ...legacyInput } = input;
  const cloudflareBuild = { ...build, input: JSON.stringify(legacyInput) } as BuildRow;
  function services(overrides: Partial<BuildScmServices> = {}): BuildScmServices {
    return {
      input: async () => [
        { url: 'https://github.com/acme/widgets.git', token: 'kcp1.alias', platform: 'github' },
      ],
      retireScm: () => {},
      assertReady: () => {},
      ...overrides,
    };
  }

  it('delivers the provider aliases with retirement for a build pinned before targets', async () => {
    const preparation = createBuilderPreparation({
      decryptSecrets: () => ({}),
      scm: { 'cloudflare-containers': services() },
    });
    await expect(preparation.prepareInput(cloudflareBuild)).resolves.toMatchObject({
      git: { url: 'https://github.com/acme/widgets.git', token: 'kcp1.alias', platform: 'github' },
      retireScm: true,
    });
  });

  it('verifies live repository authority before decrypting runner secrets', async () => {
    const decryptSecrets = vi.fn(() => ({ TOKEN: 'secret-value' }));
    const preparation = createBuilderPreparation({
      decryptSecrets,
      scm: {
        'cloudflare-containers': services({
          input: async () => {
            throw new BuildInactiveError();
          },
        }),
      },
    });
    const withSecrets = {
      ...cloudflareBuild,
      encrypted_secrets: JSON.stringify({ TOKEN: { ciphertext: 'x' } }),
    } as BuildRow;
    await expect(preparation.prepareInput(withSecrets)).resolves.toEqual({ refused: 'gone' });
    expect(decryptSecrets).not.toHaveBeenCalled();
  });

  it('keeps a provider without repository authority from preparing, retiring or capturing', async () => {
    const preparation = createBuilderPreparation({ decryptSecrets: () => ({}), scm: {} });
    await expect(preparation.prepareInput(cloudflareBuild)).resolves.toEqual({
      refused: 'unavailable',
    });
    expect(preparation.retireScm(cloudflareBuild)).toEqual({ refused: 'unavailable' });
    expect(preparation.confirmArtifact(cloudflareBuild)).toBe('cleanup_failed');
  });

  it('maps retirement and capture checks to the runner contract', () => {
    const inactive = () => {
      throw new BuildInactiveError();
    };
    const failing = createBuilderPreparation({
      decryptSecrets: () => ({}),
      scm: { 'cloudflare-containers': services({ retireScm: inactive, assertReady: inactive }) },
    });
    expect(failing.retireScm(cloudflareBuild)).toEqual({ refused: 'gone' });
    expect(failing.confirmArtifact(cloudflareBuild)).toBe('cleanup_failed');
    const ready = createBuilderPreparation({
      decryptSecrets: () => ({}),
      scm: { 'cloudflare-containers': services() },
    });
    expect(ready.retireScm(cloudflareBuild)).toBe('ok');
    expect(ready.confirmArtifact(cloudflareBuild)).toBe('ready');
  });
});
