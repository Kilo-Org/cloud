import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { createElement } from 'react';
Object.assign(globalThis, { React });
import { renderToStaticMarkup } from 'react-dom/server';
import type { AwsComputeArchitecture as AwsComputeArchitectureComponent } from './AwsComputeArchitecture';
import type { AwsComputeSettings as AwsComputeSettingsComponent } from './AwsComputeSettings';
import type { AwsConnectStep as AwsConnectStepComponent } from './AwsConnectStep';
import type { AwsLaunchStep as AwsLaunchStepComponent } from './AwsLaunchStep';
import type { AwsSignInStep as AwsSignInStepComponent } from './AwsSignInStep';
import {
  getAwsDraftStepHint,
  hasOtherDraftStepHint,
  recordAwsDraftStepHint,
} from './aws-draft-step-hint';
import {
  canContinueToLaunch,
  draftStep,
  isRetryableCheckFailure,
  pendingSetupStep,
  portalLaunchUrlFor,
  stepAfterNavigation,
} from './aws-compute-setup';

const mockData = jest.fn();
jest.mock('@/hooks/useAwsComputeData', () => ({ useAwsComputeData: () => mockData() }));

const { AwsComputeSettings } = jest.requireActual<{
  AwsComputeSettings: typeof AwsComputeSettingsComponent;
}>('./AwsComputeSettings');
const { AwsComputeArchitecture } = jest.requireActual<{
  AwsComputeArchitecture: typeof AwsComputeArchitectureComponent;
}>('./AwsComputeArchitecture');
const { AwsSignInStep } = jest.requireActual<{
  AwsSignInStep: typeof AwsSignInStepComponent;
}>('./AwsSignInStep');
const { AwsLaunchStep } = jest.requireActual<{
  AwsLaunchStep: typeof AwsLaunchStepComponent;
}>('./AwsLaunchStep');
const { AwsConnectStep } = jest.requireActual<{
  AwsConnectStep: typeof AwsConnectStepComponent;
}>('./AwsConnectStep');

const accountId = '123456789012';
const stackName = `kilo-${'a'.repeat(32)}`;
const launch = {
  launchUrl: 'https://example.com/cloudformation',
  accountId,
  stackName,
  templateVersion: 1,
};
const pendingStatus = {
  isPending: false,
  isError: false,
  isSuccess: true,
  data: {
    state: 'pending',
    generation: '00000000-0000-4000-8000-000000000000',
    accountId,
    stackName,
    templateVersion: 1,
  },
};
const readyStatus = {
  isPending: false,
  isError: false,
  isSuccess: true,
  data: {
    state: 'ready',
    accountId,
    roleArn: `arn:aws:iam::${accountId}:role/kilo-example`,
    stackId: `arn:aws:cloudformation:eu-west-1:${accountId}:stack/${stackName}/example`,
    region: 'eu-west-1',
    templateVersion: 3,
    egressIp: '203.0.113.10',
    lastVerifiedAt: '2026-01-01T00:00:00.000Z',
  },
};
const enrolled = {
  isPending: false,
  isError: false,
  isSuccess: true,
  data: { enrolled: true, available: true },
};

function mutation(overrides: Record<string, unknown> = {}) {
  return {
    submittedAt: 0,
    isPending: false,
    isIdle: true,
    isError: false,
    isSuccess: false,
    error: null,
    data: undefined,
    reset: jest.fn(),
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
    ...overrides,
  };
}

function data(overrides: Record<string, unknown> = {}) {
  return {
    enrollment: enrolled,
    status: {
      isPending: false,
      isError: false,
      isSuccess: true,
      data: null,
      refetch: jest.fn(),
    },
    prepare: mutation(),
    instructions: mutation(),
    validate: mutation(),
    discard: mutation(),
    updateInstructions: mutation(),
    disconnect: mutation(),
    ...overrides,
  };
}

type SignInProps = React.ComponentProps<typeof AwsSignInStep>;
type LaunchProps = React.ComponentProps<typeof AwsLaunchStep>;
type ConnectProps = React.ComponentProps<typeof AwsConnectStep>;

function render(): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: queryClient }, createElement(AwsComputeSettings))
  );
}

function buttonMarkup(markup: string, label: string): string {
  const end = markup.indexOf(label);
  return markup.slice(markup.lastIndexOf('<button', end), end);
}

function timelineRow(markup: string, label: string): string {
  const end = markup.indexOf(label);
  return markup.slice(markup.lastIndexOf('<li', end), markup.indexOf('</li>', end));
}

function spinners(markup: string): number {
  return markup.match(/animate-spin rounded-full/g)?.length ?? 0;
}

function renderSignIn(overrides: Partial<SignInProps> = {}): string {
  return renderToStaticMarkup(
    createElement(AwsSignInStep, {
      accountId,
      mode: null,
      onModeChange: jest.fn(),
      portal: { portalUrl: '', roleName: '' },
      onPortalChange: jest.fn(),
      showPortalErrors: false,
      disabled: false,
      onContinue: jest.fn(),
      ...overrides,
    })
  );
}

function renderLaunch(overrides: Partial<LaunchProps> = {}): string {
  return renderToStaticMarkup(
    createElement(AwsLaunchStep, {
      accountId,
      launch: { launchUrl: launch.launchUrl },
      portalLaunchUrl: null,
      enrolled: true,
      instructionsFailed: false,
      instructionsPending: false,
      busy: false,
      onLaunch: jest.fn(),
      onCreatedStack: jest.fn(),
      onRetry: jest.fn(),
      ...overrides,
    })
  );
}

function renderConnect(overrides: Partial<ConnectProps> = {}): string {
  return renderToStaticMarkup(
    createElement(AwsConnectStep, {
      accountId,
      enrolled: true,
      checking: false,
      checkFailed: false,
      pollExpired: false,
      busy: false,
      onCheckAgain: jest.fn(),
      onReopenLaunch: jest.fn(),
      onDiscard: jest.fn(),
      ...overrides,
    })
  );
}

let queryClient: QueryClient;

beforeEach(() => {
  mockData.mockReset();
  queryClient = new QueryClient();
});

describe('AWS compute settings', () => {
  it('shows the card summary and the architecture explainer trigger', () => {
    mockData.mockReturnValue(
      data({ enrollment: { ...enrolled, data: { enrolled: false, available: false } } })
    );
    const markup = render();

    expect(markup).toContain('AWS compute');
    expect(markup).toContain('>Beta</span>');
    expect(markup.indexOf('>Beta</span>')).toBeLessThan(markup.indexOf('Not connected'));
    expect(markup).toContain('Not connected');
    expect(markup).toContain('One private EC2 VM per workspace in your AWS account.');
    expect(markup).toContain('How AWS compute works');
  });

  it('starts an eligible owner at the account step', () => {
    mockData.mockReturnValue(data());
    const markup = render();

    expect(markup).toContain('1. Account');
    expect(markup).toContain('2. Sign-in');
    expect(markup).toContain('3. Launch');
    expect(markup).toContain('4. Connect');
    expect(markup).toContain('Enter your AWS account ID');
    expect(markup).toContain('12 digits, no dashes.');
    expect(markup).toContain('Your setup progress is saved automatically.');
    expect(markup).toContain('Continue');
    expect(markup).not.toContain('How do you sign in to AWS?');
    expect(markup).not.toContain('Create the stack in AWS');
    expect(markup.match(/aria-current="step"/g)).toHaveLength(1);
    expect(markup.indexOf('aria-current="step"')).toBeLessThan(
      markup.indexOf('Enter your AWS account ID')
    );
  });

  it('opens a saved draft at the sign-in step', () => {
    mockData.mockReturnValue(data({ status: pendingStatus }));
    const markup = render();

    expect(markup).toContain('How do you sign in to AWS?');
    expect(markup).toContain('AWS Access Portal (SSO)');
    expect(markup).toContain('AWS Console directly');
    expect(markup).toContain('Continue to launch');
    expect(markup).toContain('Account');
    expect(markup).toContain(accountId);
    expect(markup).not.toContain('Create the stack in AWS');
    expect(markup.match(/aria-current="step"/g)).toHaveLength(1);
    expect(markup.indexOf('aria-current="step"')).toBeGreaterThan(markup.indexOf('1. Account'));
    expect(markup.indexOf('aria-current="step"')).toBeLessThan(markup.indexOf('2. Sign-in'));
  });

  it('opens a saved draft at Connect while AWS creates the stack', () => {
    mockData.mockReturnValue(
      data({
        status: pendingStatus,
        instructions: mutation({ isSuccess: true, data: launch }),
        validate: mutation({
          isSuccess: true,
          data: { state: 'waiting', reason: 'stack_in_progress' },
        }),
      })
    );
    const markup = render();

    expect(markup).toContain('Waiting for the AWS stack');
    expect(markup).toContain('Waiting for CloudFormation stack');
    expect(markup).toContain('Provisioning VPC, IAM roles &amp; stack proxy');
    expect(markup).toContain('Verifying AWS setup');
    expect(markup).toContain('~4 min');
    expect(markup).not.toContain('In progress');
    expect(markup).toContain('Re-open AWS link');
    expect(markup).not.toContain('How do you sign in to AWS?');
    expect(markup.match(/aria-current="step"/g)).toHaveLength(1);
    expect(markup.indexOf('aria-current="step"')).toBeGreaterThan(markup.indexOf('3. Launch'));
    expect(markup.indexOf('aria-current="step"')).toBeLessThan(markup.indexOf('4. Connect'));
  });

  it('shows a failed check with the server error and a retry', () => {
    mockData.mockReturnValue(
      data({
        status: pendingStatus,
        instructions: mutation({ isSuccess: true, data: launch }),
        validate: mutation({
          submittedAt: 1,
          isError: true,
          error: {
            message:
              'The AWS stack failed or was deleted. Delete any failed stack, then restart setup.',
          },
        }),
      })
    );
    const markup = render();

    expect(markup).toContain(
      'The AWS stack failed or was deleted. Delete any failed stack, then restart setup.'
    );
    expect(markup).toContain('Connection check did not pass');
    expect(markup).toContain('Check connection again');
    expect(markup).toContain('Discard setup');
  });

  it('shows the connected state with its real region and controls', () => {
    mockData.mockReturnValue(
      data({
        status: readyStatus,
        validate: mutation({ isSuccess: true, data: readyStatus.data }),
      })
    );
    const markup = render();

    expect(markup).toContain('Connected');
    expect(markup).toContain('eu-west-1');
    const connectionDetails = markup.match(
      /<details[^>]*><summary[^>]*>Connection details<\/summary>[\s\S]*?<\/details>/
    )?.[0];
    expect(connectionDetails).not.toMatch(/^<details[^>]*\bopen\b/);
    expect(connectionDetails).toContain(`arn:aws:iam::${accountId}:role/kilo-example`);
    expect(markup).toContain(`<time dateTime="${readyStatus.data.lastVerifiedAt}">`);
    expect(markup).toContain('203.0.113.10');
    expect(markup).toContain('Check connection');
    expect(markup).toContain('Check stack for updates');
    expect(markup).toContain('Open AWS stack');
    expect(markup).toContain('Disconnect AWS compute');
    expect(markup).toContain('Connection check passed.');
    expect(markup).not.toContain('Continue');
    expect(markup).not.toContain('1. Account');
  });

  it('shows the update actions and keeps stack details collapsed on a connected stack', () => {
    mockData.mockReturnValue(
      data({
        status: {
          ...readyStatus,
          data: {
            ...readyStatus.data,
            templateVersion: 2,
            stackStatus: 'UPDATE_ROLLBACK_COMPLETE',
            updateAvailable: true,
            egressAllocationId: 'eipalloc-0123456789abcdef0',
            proxy: { connected: true, proxyVersion: '2026.12.08-1' },
          },
        },
        updateInstructions: mutation({
          isSuccess: true,
          data: {
            stackName,
            stackId: readyStatus.data.stackId,
            region: readyStatus.data.region,
            accountId,
            stackStatus: 'UPDATE_ROLLBACK_COMPLETE',
            rolledBack: true,
            updateAvailable: true,
            requiresStagedMigration: false,
            currentTemplateVersion: 2,
            latestTemplateVersion: 2,
            currentHostAmiId: 'ami-0123456789abcdef0',
            latestHostAmiId: 'ami-fedcba98765432100',
            tierSupport: 'supported',
            egressAllocationId: 'eipalloc-0123456789abcdef0',
            egressIp: '203.0.113.10',
            proxy: { connected: true, proxyVersion: '2026.12.08-1' },
            templateUrl: 'https://kilo-releases.s3.us-east-1.amazonaws.com/v2/template.ec2.json',
            changeSetCommand:
              'aws cloudformation create-change-set --region eu-west-1 --stack-name kilo-test',
            consoleUrl: 'https://eu-west-1.console.aws.amazon.com/cloudformation/home',
          },
        }),
      })
    );
    const markup = render();
    expect(markup).toContain('The last CloudFormation update rolled back.');
    const stackDetails = markup.match(
      /<details[^>]*><summary[^>]*>Stack details<\/summary>[\s\S]*?<\/details>/
    )?.[0];
    expect(stackDetails).not.toMatch(/^<details[^>]*\bopen\b/);
    expect(stackDetails).toContain('2026.12.08-1');
    expect(stackDetails).toContain('ami-fedcba98765432100');
    expect(markup).toContain('Stack update available');
    expect(markup).toContain('aws cloudformation create-change-set --region eu-west-1');
    expect(markup).toContain('Open AWS change sets');
    expect(markup).toContain('Copy update command');
    expect(markup).toContain(
      'https://eu-west-1.console.aws.amazon.com/cloudshell/home?region=eu-west-1'
    );
    expect(markup).toContain(
      `https://eu-west-1.console.aws.amazon.com/cloudformation/home?region=eu-west-1#/stacks/stackinfo?stackId=${encodeURIComponent(readyStatus.data.stackId)}`
    );
    expect(markup).toContain('CloudFormation template URL');
    expect(markup).toContain('EgressAllocationId');
    expect(markup).toContain('ProxyRelease');
    expect(markup).toContain('baked');
  });

  it('hides update actions for instructions from a different stack', () => {
    const otherStackId = readyStatus.data.stackId.replace(stackName, 'other-stack');
    mockData.mockReturnValue(
      data({
        status: readyStatus,
        validate: mutation({
          isSuccess: true,
          data: { ...readyStatus.data, stackId: otherStackId },
        }),
        updateInstructions: mutation({
          isSuccess: true,
          data: {
            stackId: otherStackId,
            region: readyStatus.data.region,
            accountId,
            updateAvailable: true,
            changeSetCommand: 'aws cloudformation create-change-set --stack-name other-stack',
          },
        }),
      })
    );
    const markup = render();

    expect(markup).toContain('The connected stack changed.');
    expect(markup).not.toContain('Open AWS change sets');
    expect(markup).not.toContain('Connection check passed.');
    expect(markup).not.toContain('other-stack');
  });

  it('shows no update action when no image or tier update was detected', () => {
    mockData.mockReturnValue(
      data({
        status: readyStatus,
        updateInstructions: mutation({
          isSuccess: true,
          data: {
            stackName,
            stackId: readyStatus.data.stackId,
            region: readyStatus.data.region,
            accountId,
            stackStatus: 'CREATE_COMPLETE',
            rolledBack: false,
            updateAvailable: false,
            requiresStagedMigration: false,
            currentTemplateVersion: 2,
            latestTemplateVersion: 2,
            currentHostAmiId: 'ami-0123456789abcdef0',
            latestHostAmiId: 'ami-0123456789abcdef0',
            tierSupport: 'supported',
            egressAllocationId: 'eipalloc-0123456789abcdef0',
            egressIp: '203.0.113.10',
            proxy: { connected: true },
            templateUrl: 'https://kilo-releases.s3.us-east-1.amazonaws.com/v2/template.ec2.json',
            consoleUrl: 'https://us-east-1.console.aws.amazon.com/cloudformation/home',
          },
        }),
      })
    );
    const markup = render();
    expect(markup).toContain('No image or tier update detected');
    expect(markup).toContain('An AMI override can differ');
    expect(markup).not.toContain('Copy update command');
    expect(markup).not.toContain('Open AWS change sets');
    expect(markup).not.toContain('Copy template URL');
  });

  it('reports an unavailable proxy status instead of a disconnect', () => {
    mockData.mockReturnValue(
      data({
        status: readyStatus,
        updateInstructions: mutation({
          isSuccess: true,
          data: {
            stackName,
            stackId: readyStatus.data.stackId,
            region: readyStatus.data.region,
            accountId,
            stackStatus: 'CREATE_COMPLETE',
            rolledBack: false,
            updateAvailable: false,
            requiresStagedMigration: false,
            currentTemplateVersion: 2,
            latestTemplateVersion: 2,
            currentHostAmiId: 'ami-0123456789abcdef0',
            latestHostAmiId: 'ami-0123456789abcdef0',
            tierSupport: 'supported',
            egressAllocationId: 'eipalloc-0123456789abcdef0',
            egressIp: '203.0.113.10',
            proxy: { connected: false, unavailable: true },
            templateUrl: 'https://kilo-releases.s3.us-east-1.amazonaws.com/v2/template.ec2.json',
            consoleUrl: 'https://us-east-1.console.aws.amazon.com/cloudformation/home',
          },
        }),
      })
    );
    const markup = render();
    expect(markup).toContain('Status unavailable');
    expect(markup).not.toContain('>Disconnected<');
  });

  it('gates v1 to v2 stack updates behind a staged migration warning without emitting a Change Set command', () => {
    mockData.mockReturnValue(
      data({
        status: {
          ...readyStatus,
          data: {
            ...readyStatus.data,
            templateVersion: 1,
            updateAvailable: true,
            egressAllocationId: 'eipalloc-0123456789abcdef0',
          },
        },
        updateInstructions: mutation({
          isSuccess: true,
          data: {
            stackName,
            stackId: readyStatus.data.stackId,
            region: readyStatus.data.region,
            accountId,
            stackStatus: 'CREATE_COMPLETE',
            rolledBack: false,
            updateAvailable: true,
            requiresStagedMigration: true,
            currentTemplateVersion: 1,
            latestTemplateVersion: 2,
            currentHostAmiId: 'ami-0123456789abcdef0',
            latestHostAmiId: 'ami-fedcba98765432100',
            tierSupport: 'supported',
            egressAllocationId: 'eipalloc-0123456789abcdef0',
            egressIp: '203.0.113.10',
            proxy: { connected: true, proxyVersion: 'baked' },
            templateUrl: 'https://kilo-releases.s3.us-east-1.amazonaws.com/v2/template.ec2.json',
            consoleUrl: 'https://us-east-1.console.aws.amazon.com/cloudformation/home',
          },
        }),
      })
    );
    const markup = render();
    expect(markup).toContain('Migration not available yet');
    expect(markup).toContain('Updating a Template v1 stack to v2 is not available yet.');
    expect(markup).toContain('this stack must stay as it is');
    expect(markup).toContain('eipalloc-0123456789abcdef0');
    expect(markup).not.toContain('release the v1 proxy');
    expect(markup).not.toContain('Stack update available');
    expect(markup).not.toContain('Copy update command');
    expect(markup).not.toContain('Open AWS change sets');
    expect(markup).not.toContain('Copy template URL');
  });

  it('shows no Change Set action for a v1 live stack with a v1 target update', () => {
    mockData.mockReturnValue(
      data({
        status: {
          ...readyStatus,
          data: {
            ...readyStatus.data,
            templateVersion: 1,
            updateAvailable: true,
            egressAllocationId: 'eipalloc-0123456789abcdef0',
          },
        },
        updateInstructions: mutation({
          isSuccess: true,
          data: {
            stackName,
            stackId: readyStatus.data.stackId,
            region: readyStatus.data.region,
            accountId,
            stackStatus: 'CREATE_COMPLETE',
            rolledBack: false,
            updateAvailable: true,
            requiresStagedMigration: false,
            currentTemplateVersion: 1,
            latestTemplateVersion: 1,
            currentHostAmiId: 'ami-0123456789abcdef0',
            latestHostAmiId: 'ami-fedcba98765432100',
            tierSupport: 'supported',
            egressAllocationId: 'eipalloc-0123456789abcdef0',
            egressIp: '203.0.113.10',
            proxy: { connected: true, proxyVersion: 'baked' },
            templateUrl: 'https://kilo-releases.s3.us-east-1.amazonaws.com/v1/template.ec2.json',
            consoleUrl: 'https://us-east-1.console.aws.amazon.com/cloudformation/home',
          },
        }),
      })
    );
    const markup = render();
    expect(markup).toContain('In-place update not offered');
    expect(markup).toContain('In-place updates need Template v2');
    expect(markup).toContain('eipalloc-0123456789abcdef0');
    expect(markup).not.toContain('Stack update available');
    expect(markup).not.toContain('Copy update command');
    expect(markup).not.toContain('Open AWS change sets');
    expect(markup).not.toContain('Copy template URL');
  });

  it('shows the server error when a connected check fails', () => {
    mockData.mockReturnValue(
      data({
        status: readyStatus,
        validate: mutation({
          submittedAt: 1,
          isError: true,
          error: { message: 'The stack role can no longer be assumed.' },
        }),
      })
    );
    const markup = render();

    expect(markup).toContain('The stack role can no longer be assumed.');
    expect(markup).toContain('Check connection');
    expect(markup).not.toContain('Connection check passed.');
  });

  it('disables Disconnect when the owner is not enrolled', () => {
    mockData.mockReturnValue(
      data({
        enrollment: { ...enrolled, data: { enrolled: false, available: false } },
        status: readyStatus,
      })
    );
    const markup = render();

    expect(markup).toContain('This connection remains saved. Contact Kilo to enable AWS compute.');
    expect(buttonMarkup(markup, 'Disconnect AWS compute')).toContain('disabled');
  });

  it('keeps a saved pending setup visible when the owner is not enrolled', () => {
    mockData.mockReturnValue(
      data({
        enrollment: { ...enrolled, data: { enrolled: false, available: false } },
        status: pendingStatus,
      })
    );
    const markup = render();

    expect(markup).toContain('Setup saved in Kilo');
    expect(markup).toContain('Contact Kilo to enable AWS compute.');
    expect(markup).toContain('Kilo cannot check this saved setup until AWS compute is enabled.');
  });

  it('shows the API loading state before the AWS settings arrive', () => {
    mockData.mockReturnValue(
      data({
        enrollment: { isPending: true, isError: false, isSuccess: false, data: undefined },
      })
    );
    const markup = render();

    expect(markup).toContain('Loading AWS settings…');
  });

  it('shows the load error with a retry', () => {
    mockData.mockReturnValue(
      data({
        status: { isPending: false, isError: true, isSuccess: false, data: undefined },
      })
    );
    const markup = render();

    expect(markup).toContain('AWS settings could not be loaded.');
    expect(markup).toContain('Retry');
  });

  it('explains why AWS setup is disabled for an owner that is not enabled', () => {
    mockData.mockReturnValue(
      data({
        enrollment: { ...enrolled, data: { enrolled: false, available: false } },
      })
    );
    expect(render()).toContain('AWS compute is not enabled. Contact Kilo.');
  });

  it('shows the unavailable setup state for an enrolled owner', () => {
    mockData.mockReturnValue(
      data({
        enrollment: { ...enrolled, data: { enrolled: true, available: false } },
      })
    );
    expect(render()).toContain('AWS setup is unavailable. Try again later.');
  });
});

describe('AWS architecture explainer', () => {
  const markup = () => renderToStaticMarkup(createElement(AwsComputeArchitecture));

  it('shows Kilo starting sandboxes that reach the internet only through the proxy', () => {
    const html = markup();

    for (const label of [
      'KILO · CONTROL PLANE',
      'Starts sandboxes',
      'starts 1 VM per workspace',
      'YOUR AWS ACCOUNT',
      'PRIVATE · NO INTERNET',
      'placeholder token',
      'no AWS access',
      'Swaps tokens',
      'Controls egress',
      'Elastic IP',
      'Network secrets',
      'Your KMS key',
      'Git tokens',
    ]) {
      expect(html).toContain(label);
    }
    expect(html.match(/>Sandbox</g)).toHaveLength(3);
    expect(html.match(/>Disk</g)).toHaveLength(3);
  });

  it('makes no fixed size, region or S3 encryption claim', () => {
    const html = markup();

    expect(html).not.toContain('2 vCPUs');
    expect(html).not.toContain('8 GiB');
    expect(html).not.toContain('us-east-1');
    expect(html).not.toContain('N. Virginia');
    expect(html).not.toContain('S3 artifacts');
  });
});

describe('AWS sign-in step', () => {
  it('offers the portal and console choices before a choice is made', () => {
    const markup = renderSignIn();

    expect(markup).toContain('How do you sign in to AWS?');
    expect(markup).toContain('AWS Access Portal (SSO)');
    expect(markup).toContain('AWS Console directly');
    expect(markup).not.toContain('This is your sign-in role, not a role for Kilo.');
    expect(markup).not.toContain('Before launching:');
  });

  it('explains the portal role in monochrome and warns about insufficient roles', () => {
    const markup = renderSignIn({
      mode: 'portal',
      portal: {
        portalUrl: 'https://d-1234567890.awsapps.com/start',
        roleName: 'AdministratorAccess',
      },
    });

    expect(markup).toContain('Access portal URL');
    expect(markup).toContain('Browser-only');
    expect(markup).toContain('Your portal role name');
    expect(markup).toContain('This is your sign-in role, not a role for Kilo.');
    expect(markup).toContain('Which role to pick:');
    expect(markup).toContain('PowerUserAccess');
    expect(markup).toContain('ReadOnlyAccess');
    expect(markup).toContain('iam:CreateRole');
    expect(markup).toContain('The template creates two IAM roles.');
    expect(markup).toContain('AdministratorAccess');
    expect(markup).toContain('Copy name');
  });

  it('reminds a console user about the account and the required permissions', () => {
    const markup = renderSignIn({ mode: 'console' });

    expect(markup).toContain('Before launching:');
    expect(markup).toContain('account');
    expect(markup).toContain(accountId);
    expect(markup).toContain('You do not need to create an IAM role for Kilo.');
    expect(markup).toContain('PowerUserAccess');
    expect(markup).not.toContain('Access portal URL');
  });

  it('shows required portal errors when validation fails', () => {
    const markup = renderSignIn({ mode: 'portal', showPortalErrors: true });

    expect(markup).toContain(
      'Enter the portal URL, such as https://d-1234567890.awsapps.com/start.'
    );
    expect(markup).toContain(
      'Enter the role name your access portal shows, such as AdministratorAccess.'
    );
  });
});

describe('AWS launch step', () => {
  it('launches with the portal shortcut when the portal link is ready', () => {
    const markup = renderLaunch({
      accountId,
      launch,
      portalLaunchUrl:
        'https://d-1234567890.awsapps.com/start/#/console?account_id=123456789012&role_name=AdministratorAccess',
    });

    expect(markup).toContain('Create the stack in AWS');
    expect(markup).toContain('Leave all parameters as-is.');
    expect(markup).toContain('IAM acknowledgement');
    expect(markup).toContain('Create stack');
    expect(markup).toContain('Kilo checks the stack automatically.');
    expect(markup).toContain('If this step is still open');
    expect(markup).toContain('Sign in &amp; launch stack in AWS');
    expect(markup).toContain('Launch without portal');
    expect(markup).toContain('I created the stack');
    expect(markup).toContain(accountId);
  });

  it('launches directly when no portal link is ready', () => {
    const markup = renderLaunch();

    expect(markup).toContain('Launch stack in AWS');
    expect(markup).toContain('I created the stack');
    expect(markup).not.toContain('Launch without portal');
    expect(markup).not.toContain('Sign in &amp; launch stack in AWS');
  });

  it('shows the preparing state while the launch link builds', () => {
    const markup = renderLaunch({ launch: undefined, instructionsPending: true });

    expect(markup).toContain('Preparing launch link…');
    expect(markup).not.toContain('Retry launch link');
  });

  it('offers to prepare the launch link when none was requested yet', () => {
    const markup = renderLaunch({ launch: undefined });

    expect(markup).toContain('Prepare launch link');
    expect(markup).not.toContain('Preparing launch link…');
  });

  it('offers a retry when the launch link failed', () => {
    const markup = renderLaunch({ launch: undefined, instructionsFailed: true });

    expect(markup).toContain('Retry launch link');
    expect(markup).not.toContain('Preparing launch link…');
  });

  it('explains that an unenrolled owner cannot prepare a launch link', () => {
    const markup = renderLaunch({ launch: undefined, enrolled: false });

    expect(markup).toContain('Kilo cannot prepare the launch link until AWS compute is enabled.');
    expect(markup).not.toContain('Preparing launch link…');
  });
});

describe('AWS connect step', () => {
  it('shows one neutral waiting timeline for any waiting reason', () => {
    const markup = renderConnect();

    expect(markup).toContain('Waiting for the AWS stack');
    expect(markup).toContain(
      'Kilo checks every 15 seconds for up to 20 minutes. You can close settings and come back later.'
    );
    expect(markup).toContain('Setup prepared in Kilo');
    expect(markup).toContain('Waiting for CloudFormation stack');
    expect(markup).toContain('Checking every 15s');
    expect(markup).toContain('Provisioning VPC, IAM roles &amp; stack proxy');
    expect(markup).toContain('~4 min');
    expect(markup).toContain('Verifying AWS setup');
    expect(markup).toContain(
      '<p class="sr-only" role="status" aria-atomic="true">Waiting for the AWS stack</p>'
    );
    expect(markup).not.toContain('Creating');
    expect(markup).not.toContain('In progress');
    expect(markup).not.toContain('Detected');
  });

  it('reports a check error without claiming progress', () => {
    const markup = renderConnect({ checkFailed: true });

    expect(markup).toContain('Connection check did not pass');
    expect(markup).toContain('CloudFormation stack not confirmed');
    expect(markup).toContain('Not confirmed');
    expect(markup).toContain('Not verified');
    expect(markup).not.toContain('Did not pass');
    expect(markup).not.toContain('In progress');
    expect(markup).not.toContain('Creating');
  });

  it('reports the timeout without claiming progress', () => {
    const markup = renderConnect({ pollExpired: true });

    expect(markup).toContain('Kilo stopped checking');
    expect(markup).toContain('CloudFormation stack not confirmed');
    expect(markup).toContain('Not confirmed');
    expect(markup).toContain('Not verified');
    expect(markup).not.toContain('Did not pass');
    expect(markup).not.toContain('In progress');
  });

  it('keeps the neutral live message while a poll is pending', () => {
    const waiting = renderConnect();
    const pending = renderConnect({ checking: true });
    const status =
      '<p class="sr-only" role="status" aria-atomic="true">Waiting for the AWS stack</p>';

    expect(waiting).toContain(status);
    expect(pending).toContain(status);
    expect(pending).not.toContain('aria-atomic="true">Checking the stack in Kilo');
  });

  it('shows the checking state', () => {
    const markup = renderConnect({ checking: true });

    expect(markup).toContain('Checking the stack in Kilo…');
    expect(markup).toContain('Kilo reads the stack, its launch template and its egress address.');
    expect(markup).toContain('Checking now');
  });

  it('spins one row: the stack wait between checks, the check during one', () => {
    const waiting = renderConnect();
    const checking = renderConnect({ checking: true });

    expect(spinners(waiting)).toBe(1);
    expect(spinners(checking)).toBe(1);
    expect(timelineRow(waiting, 'Waiting for CloudFormation stack')).toContain('animate-spin');
    expect(timelineRow(checking, 'Waiting for CloudFormation stack')).not.toContain('animate-spin');
    expect(timelineRow(waiting, 'Verifying AWS setup')).not.toContain('animate-spin');
    expect(timelineRow(checking, 'Verifying AWS setup')).toContain('animate-spin');
  });

  it('spins no row for a failed or expired check', () => {
    expect(spinners(renderConnect({ checkFailed: true }))).toBe(0);
    expect(spinners(renderConnect({ pollExpired: true }))).toBe(0);
  });

  it('reports the last check error when the window ends without a finished stack', () => {
    const markup = renderConnect({
      pollExpired: true,
      errorMessage: 'AWS setup is unavailable. Try again later.',
    });

    expect(markup).toContain('The 20-minute check window ended.');
    expect(markup).toContain('AWS setup is unavailable. Try again later.');
    expect(markup).toContain('Check connection again');
  });

  it('keeps the not-enrolled and expired messages', () => {
    const expired = renderConnect({ pollExpired: true });
    const saved = renderConnect({ enrolled: false });

    expect(expired).toContain('Kilo stopped checking');
    expect(expired).toContain('Check connection again');
    expect(saved).toContain('Setup saved in Kilo');
    expect(saved).toContain('Kilo cannot check this saved setup until AWS compute is enabled.');
    expect(saved).not.toContain('Check connection again');
  });
});

describe('AWS setup transitions', () => {
  it('retries only a check that failed because Kilo could not check', () => {
    expect(
      isRetryableCheckFailure({
        data: { code: 'SERVICE_UNAVAILABLE', upstreamCode: 'byoc_aws_setup_unavailable' },
      })
    ).toBe(true);
    expect(isRetryableCheckFailure({ data: { code: 'SERVICE_UNAVAILABLE' } })).toBe(false);
    expect(isRetryableCheckFailure({ data: { code: 'PRECONDITION_FAILED' } })).toBe(false);
    expect(
      isRetryableCheckFailure({
        data: { code: 'PRECONDITION_FAILED', upstreamCode: 'byoc_aws_stack_failed' },
      })
    ).toBe(false);
    expect(isRetryableCheckFailure({ message: 'AWS setup is unavailable.' })).toBe(false);
    expect(isRetryableCheckFailure(null)).toBe(false);
    expect(isRetryableCheckFailure(undefined)).toBe(false);
    expect(isRetryableCheckFailure(new Error('failed'))).toBe(false);
  });

  it('resumes a saved draft at Connect while AWS works on the stack', () => {
    const base = {
      enrolled: true,
      stackInProgress: false,
      checksStarted: false,
      checkFailed: false,
      pollExpired: false,
    };
    expect(pendingSetupStep(base)).toBe(2);
    expect(pendingSetupStep({ ...base, stackInProgress: true })).toBe(4);
    expect(pendingSetupStep({ ...base, checksStarted: true })).toBe(4);
    expect(pendingSetupStep({ ...base, checkFailed: true })).toBe(4);
    expect(pendingSetupStep({ ...base, pollExpired: true })).toBe(4);
    expect(pendingSetupStep({ ...base, enrolled: false })).toBe(4);
  });

  it('keeps a reopened draft on Connect while a poll is pending', () => {
    const base = {
      selected: null,
      enrolled: true,
      lastWaitingReason: null as string | null,
      checksStarted: false,
      checkFailed: false,
      pollExpired: false,
    };

    expect(draftStep({ ...base, lastWaitingReason: 'stack_in_progress' })).toBe(4);
    expect(draftStep({ ...base, lastWaitingReason: 'stack_missing' })).toBe(2);
    expect(draftStep(base)).toBe(2);
    expect(draftStep({ ...base, checksStarted: true })).toBe(4);
    expect(draftStep({ ...base, selected: 2, lastWaitingReason: 'stack_in_progress' })).toBe(2);
    expect(draftStep({ ...base, checkFailed: true })).toBe(4);
  });

  it('keeps the remembered reason across a remount', () => {
    recordAwsDraftStepHint(queryClient, undefined, 'g1', 0, undefined);
    recordAwsDraftStepHint(queryClient, undefined, 'g1', Date.now(), 'stack_in_progress');
    const hint = getAwsDraftStepHint(queryClient, undefined, 'g1');

    // The panel unmounts and remounts; the next validate poll is pending, so no live reason exists.
    expect(hint?.reason).toBe('stack_in_progress');
    expect(
      draftStep({
        selected: null,
        enrolled: true,
        lastWaitingReason: hint?.reason ?? null,
        checksStarted: false,
        checkFailed: false,
        pollExpired: false,
      })
    ).toBe(4);
  });

  it('records that checks started before the first waiting reason', () => {
    recordAwsDraftStepHint(queryClient, undefined, 'g1', 0, undefined, true);
    const started = getAwsDraftStepHint(queryClient, undefined, 'g1');
    expect(started?.checksStarted).toBe(true);
    expect(started?.reason).toBeUndefined();

    recordAwsDraftStepHint(queryClient, undefined, 'g1', Date.now(), 'stack_in_progress', true);
    expect(getAwsDraftStepHint(queryClient, undefined, 'g1')).toMatchObject({
      checksStarted: true,
      reason: 'stack_in_progress',
    });
  });

  it('does not seed a replacement draft from the discarded draft result', () => {
    recordAwsDraftStepHint(queryClient, undefined, 'g1', 0, undefined);
    recordAwsDraftStepHint(queryClient, undefined, 'g1', Date.now(), 'stack_in_progress');
    const staleSubmittedAt = Date.now() - 1000;

    recordAwsDraftStepHint(queryClient, undefined, 'g2', staleSubmittedAt, 'stack_in_progress');
    const hint = getAwsDraftStepHint(queryClient, undefined, 'g2');
    const lastWaitingReason = hint && staleSubmittedAt >= hint.since ? (hint.reason ?? null) : null;

    expect(hasOtherDraftStepHint(queryClient, undefined, 'g2')).toBe(false);
    expect(hint?.reason).toBeUndefined();
    expect(lastWaitingReason).toBeNull();
    expect(
      draftStep({
        selected: null,
        enrolled: true,
        lastWaitingReason,
        checksStarted: false,
        checkFailed: false,
        pollExpired: false,
      })
    ).toBe(2);

    recordAwsDraftStepHint(queryClient, undefined, 'g2', Date.now(), 'stack_in_progress');
    expect(getAwsDraftStepHint(queryClient, undefined, 'g2')?.reason).toBe('stack_in_progress');
  });

  it('keeps the personal and organization hints apart', () => {
    recordAwsDraftStepHint(queryClient, undefined, 'g1', 0, undefined);
    recordAwsDraftStepHint(queryClient, undefined, 'g1', Date.now(), 'stack_in_progress');

    expect(getAwsDraftStepHint(queryClient, 'org-1', 'g1')).toBeNull();
    expect(hasOtherDraftStepHint(queryClient, 'org-1', 'g1')).toBe(false);
  });

  it('continues to launch for console sign-in and only for a complete portal', () => {
    const emptyPortal = { portalUrl: '', roleName: '' };
    const portal = {
      portalUrl: 'https://d-1234567890.awsapps.com/start',
      roleName: 'AdministratorAccess',
    };

    expect(canContinueToLaunch({ mode: null, portal: emptyPortal })).toBe(false);
    expect(canContinueToLaunch({ mode: 'console', portal: emptyPortal })).toBe(true);
    expect(canContinueToLaunch({ mode: 'portal', portal })).toBe(true);
    expect(canContinueToLaunch({ mode: 'portal', portal: emptyPortal })).toBe(false);
    expect(canContinueToLaunch({ mode: 'portal', portal: { ...portal, roleName: '' } })).toBe(
      false
    );
    expect(
      canContinueToLaunch({ mode: 'portal', portal: { ...portal, portalUrl: 'example.com' } })
    ).toBe(false);
  });

  it('requires the sign-in choice on every route into Launch', () => {
    const emptyPortal = { portalUrl: '', roleName: '' };
    const portal = {
      portalUrl: 'https://d-1234567890.awsapps.com/start',
      roleName: 'AdministratorAccess',
    };

    expect(stepAfterNavigation(3, { mode: null, portal: emptyPortal })).toBe(2);
    expect(stepAfterNavigation(3, { mode: 'portal', portal: emptyPortal })).toBe(2);
    expect(stepAfterNavigation(3, { mode: 'portal', portal })).toBe(3);
    expect(stepAfterNavigation(3, { mode: 'console', portal: emptyPortal })).toBe(3);
    expect(stepAfterNavigation(1, { mode: null, portal: emptyPortal })).toBe(1);
    expect(stepAfterNavigation(2, { mode: null, portal: emptyPortal })).toBe(2);
    expect(stepAfterNavigation(4, { mode: null, portal: emptyPortal })).toBe(4);
  });

  it('ignores saved portal values when the user chooses the AWS Console', () => {
    const portal = {
      portalUrl: 'https://d-1234567890.awsapps.com/start',
      roleName: 'AdministratorAccess',
    };

    expect(portalLaunchUrlFor({ mode: 'console', portal, launch })).toBeNull();
    expect(portalLaunchUrlFor({ mode: null, portal, launch })).toBeNull();
    expect(portalLaunchUrlFor({ mode: 'portal', portal, launch: undefined })).toBeNull();
    expect(portalLaunchUrlFor({ mode: 'portal', portal, launch })).toContain(
      'https://d-1234567890.awsapps.com/start/#/console'
    );
  });

  it('launches directly when the console user has saved portal values', () => {
    const portal = {
      portalUrl: 'https://d-1234567890.awsapps.com/start',
      roleName: 'AdministratorAccess',
    };
    const markup = renderLaunch({
      portalLaunchUrl: portalLaunchUrlFor({ mode: 'console', portal, launch }),
    });

    expect(markup).toContain('Launch stack in AWS');
    expect(markup).not.toContain('Launch without portal');
    expect(markup).not.toContain('Sign in &amp; launch stack in AWS');
  });
});

describe('AWS launch instructions cache bounds', () => {
  it('expires, isolates owners and generations, evicts oldest and clears on invalidation', async () => {
    const {
      AWS_LAUNCH_INSTRUCTIONS_CACHE_MAX_ENTRIES,
      AWS_LAUNCH_INSTRUCTIONS_CACHE_TTL_MS,
      clearCachedAwsLaunchInstructions,
      getCachedAwsLaunchInstructions,
      setCachedAwsLaunchInstructions,
    } = await import('./aws-launch-instructions-cache');
    const instructions = {
      launchUrl: 'https://example.com/cloudformation',
      accountId,
      stackName,
      templateVersion: 1,
    };
    const now = 1_000_000;
    const generation = '00000000-0000-4000-8000-000000000001';

    const get = (owner: string | undefined, generationId: string, at: number) =>
      getCachedAwsLaunchInstructions(queryClient, owner, generationId, at);

    setCachedAwsLaunchInstructions(queryClient, undefined, generation, instructions, now);
    expect(get(undefined, generation, now + 1)).toEqual(instructions);
    expect(get('org-example', generation, now + 1)).toBeNull();
    expect(get(undefined, '00000000-0000-4000-8000-000000000002', now + 1)).toBeNull();
    expect(get(undefined, generation, now + AWS_LAUNCH_INSTRUCTIONS_CACHE_TTL_MS)).toBeNull();

    for (let index = 0; index < AWS_LAUNCH_INSTRUCTIONS_CACHE_MAX_ENTRIES; index += 1) {
      setCachedAwsLaunchInstructions(
        queryClient,
        undefined,
        `generation-${index}`,
        { ...instructions, stackName: `kilo-${String(index).repeat(32).slice(0, 32)}` },
        now
      );
    }
    setCachedAwsLaunchInstructions(
      queryClient,
      undefined,
      'generation-overflow',
      instructions,
      now
    );
    expect(get(undefined, 'generation-0', now + 1)).toBeNull();
    expect(get(undefined, 'generation-overflow', now + 1)).toEqual(instructions);

    clearCachedAwsLaunchInstructions(queryClient, undefined);
    expect(get(undefined, 'generation-overflow', now + 1)).toBeNull();
  });
});
