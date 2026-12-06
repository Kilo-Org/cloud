import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
Object.assign(globalThis, { React });
import { renderToStaticMarkup } from 'react-dom/server';
import type { AwsComputeSettings as AwsComputeSettingsComponent } from './AwsComputeSettings';

const mockData = jest.fn();
jest.mock('@/hooks/useAwsComputeData', () => ({ useAwsComputeData: () => mockData() }));

const { AwsComputeSettings } = jest.requireActual<{
  AwsComputeSettings: typeof AwsComputeSettingsComponent;
}>('./AwsComputeSettings');

const accountId = '123456789012';
const stackName = `kilo-${'a'.repeat(32)}`;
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
    stackId: `arn:aws:cloudformation:us-east-1:${accountId}:stack/${stackName}/example`,
    region: 'eu-west-1',
    templateVersion: 3,
    egressIp: '203.0.113.10',
    lastVerifiedAt: '2026-01-01T00:00:00.000Z',
  },
};
const launch = {
  launchUrl: 'https://example.com/cloudformation',
  accountId,
  stackName,
  templateVersion: 1,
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
    enrollment: {
      isPending: false,
      isError: false,
      isSuccess: true,
      data: { enrolled: false, available: false },
      refetch: jest.fn(),
    },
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
    ...overrides,
  };
}

function render(): string {
  return renderToStaticMarkup(createElement(AwsComputeSettings));
}

beforeEach(() => {
  mockData.mockReset();
});

describe('AWS compute settings', () => {
  it('explains the verified split without a fixed size or region claim', () => {
    mockData.mockReturnValue(data());
    const markup = render();

    expect(markup).toContain('Kilo and your AWS account');
    expect(markup).toContain('Kilo control plane');
    expect(markup).toContain('Your AWS account');
    expect(markup).toContain('One private EC2 VM per workspace');
    expect(markup).toContain('Outbound TLS');
    expect(markup).toContain('Workspace disks, images and artifacts stay in your AWS account.');
    expect(markup).toContain('Session messages and model requests go to Kilo');
    expect(markup).toContain('AWS compute is not enabled. Contact Kilo.');
    expect(markup).not.toContain('2 vCPUs');
    expect(markup).not.toContain('8 GiB');
    expect(markup).not.toContain('N. Virginia');
    expect(markup).not.toContain('us-east-1');
  });

  it('starts an eligible owner at step one in Kilo', () => {
    mockData.mockReturnValue(
      data({
        enrollment: {
          isPending: false,
          isError: false,
          isSuccess: true,
          data: { enrolled: true, available: true },
        },
      })
    );
    const markup = render();

    expect(markup).toContain('Enter your AWS account');
    expect(markup).toContain('Create the stack in AWS');
    expect(markup).toContain('Verify the connection in Kilo');
    expect(markup).toContain('Prepare AWS stack');
    expect(markup.match(/aria-current="step"/g)).toHaveLength(1);
    expect(markup.indexOf('aria-current="step"')).toBeLessThan(
      markup.indexOf('Create the stack in AWS')
    );
  });

  it('guides a pending setup with a launch action and saved progress', () => {
    mockData.mockReturnValue(
      data({
        enrollment: {
          isPending: false,
          isError: false,
          isSuccess: true,
          data: { enrolled: true, available: true },
        },
        status: pendingStatus,
        instructions: mutation({ isSuccess: true, data: launch }),
      })
    );
    const markup = render();

    expect(markup).toContain('Your setup is saved.');
    expect(markup).toContain('Launch stack');
    expect(markup).toContain('AWS IAM Identity Center');
    expect(markup).toContain('Access portal URL (optional)');
    expect(markup).toContain('Kilo checks the stack every 15 seconds for up to 20 minutes');
    expect(markup).not.toContain('Role ARN');
    expect(markup.match(/aria-current="step"/g)).toHaveLength(1);
    expect(markup.indexOf('aria-current="step"')).toBeLessThan(
      markup.indexOf('Verify the connection in Kilo')
    );
  });

  it('shows that Kilo is preparing the launch link', () => {
    mockData.mockReturnValue(
      data({
        enrollment: {
          isPending: false,
          isError: false,
          isSuccess: true,
          data: { enrolled: true, available: true },
        },
        status: pendingStatus,
        instructions: mutation({ isPending: true }),
      })
    );
    const markup = render();

    expect(markup).toContain('Preparing launch link…');
    expect(markup).not.toContain('Prepare launch link');
  });

  it('shows AWS creating the stack while Kilo waits', () => {
    mockData.mockReturnValue(
      data({
        enrollment: {
          isPending: false,
          isError: false,
          isSuccess: true,
          data: { enrolled: true, available: true },
        },
        status: pendingStatus,
        instructions: mutation({ isSuccess: true, data: launch }),
        validate: mutation({
          isSuccess: true,
          data: { state: 'waiting', reason: 'stack_in_progress' },
        }),
      })
    );
    const markup = render();

    expect(markup).toContain('AWS is creating the stack.');
    expect(markup).toContain('This usually takes about 4 minutes.');
    expect(markup.match(/aria-current="step"/g)).toHaveLength(1);
    expect(markup.indexOf('aria-current="step"')).toBeGreaterThan(
      markup.indexOf('Create the stack in AWS')
    );
  });

  it('shows a failed check with a retry action', () => {
    mockData.mockReturnValue(
      data({
        enrollment: {
          isPending: false,
          isError: false,
          isSuccess: true,
          data: { enrolled: true, available: true },
        },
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
    expect(markup).toContain('The last check did not pass.');
    expect(markup).toContain('Check connection again');
  });

  it('shows the connected state with its real region and controls', () => {
    mockData.mockReturnValue(
      data({
        enrollment: {
          isPending: false,
          isError: false,
          isSuccess: true,
          data: { enrolled: true, available: true },
        },
        status: readyStatus,
        validate: mutation({ isSuccess: true }),
      })
    );
    const markup = render();

    expect(markup).toContain('Connected');
    expect(markup).toContain('eu-west-1');
    expect(markup).toContain('Check connection');
    expect(markup).toContain('Open AWS stack');
    expect(markup).toContain('Connection check passed.');
    expect(markup).not.toContain('Prepare AWS stack');
  });

  it('keeps a saved pending setup visible when the owner is not enrolled', () => {
    mockData.mockReturnValue(
      data({
        enrollment: {
          isPending: false,
          isError: false,
          isSuccess: true,
          data: { enrolled: false, available: false },
        },
        status: pendingStatus,
      })
    );
    const markup = render();

    expect(markup).toContain('This connection remains saved. Contact Kilo to enable AWS compute.');
    expect(markup).toContain('Kilo cannot check this saved setup until AWS compute is enabled.');
    expect(markup).toContain('Prepare launch link');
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
});
