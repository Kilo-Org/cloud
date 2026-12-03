import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
Object.assign(globalThis, { React });
import { renderToStaticMarkup } from 'react-dom/server';
import type { AwsComputeSettings as AwsComputeSettingsComponent } from './AwsComputeSettings';

const mockAccess = jest.fn();
const mockData = jest.fn();
jest.mock('@/hooks/useAwsComputeAccess', () => ({ useAwsComputeAccess: () => mockAccess() }));
jest.mock('@/hooks/useAwsComputeData', () => ({ useAwsComputeData: () => mockData() }));

const { AwsComputeSettings } = jest.requireActual<{
  AwsComputeSettings: typeof AwsComputeSettingsComponent;
}>('./AwsComputeSettings');

beforeEach(() => {
  mockAccess.mockReturnValue(true);
  const mutation = { submittedAt: 0, isPending: false, error: null };
  mockData.mockReturnValue({
    enrollment: { isSuccess: true, data: { enrolled: false, available: false } },
    status: { isSuccess: true, data: null },
    prepare: mutation,
    instructions: mutation,
    validate: mutation,
    discard: mutation,
  });
});

describe('AWS compute settings', () => {
  it('describes private EC2 instances and explains an unenrolled owner', () => {
    const markup = renderToStaticMarkup(createElement(AwsComputeSettings));
    expect(markup).toContain('private EC2 instance with 2 vCPUs and 8 GiB of memory');
    expect(markup).not.toContain('AWS provider');
    expect(markup).not.toContain('MicroVM');
    expect(markup).toContain('AWS compute is not enabled. Contact Kilo.');
    expect(markup).not.toContain('This connection remains saved.');
  });

  it('guides a pending setup in three steps without a role ARN field', () => {
    const mutation = {
      submittedAt: 0,
      isPending: false,
      isIdle: false,
      isError: false,
      error: null,
      mutate: jest.fn(),
    };
    mockData.mockReturnValue({
      enrollment: { isSuccess: true, data: { enrolled: true, available: true } },
      status: {
        isSuccess: true,
        data: {
          state: 'pending',
          generation: '00000000-0000-4000-8000-000000000000',
          accountId: '123456789012',
          stackName: `kilo-${'a'.repeat(32)}`,
          templateVersion: 1,
        },
      },
      prepare: mutation,
      instructions: mutation,
      validate: { ...mutation, data: { state: 'waiting', reason: 'stack_in_progress' } },
      discard: mutation,
    });
    const markup = renderToStaticMarkup(createElement(AwsComputeSettings));
    for (const step of ['Sign in to AWS', 'Create the stack', 'Kilo connects'])
      expect(markup).toContain(step);
    expect(markup).toContain('AWS IAM Identity Center');
    expect(markup).toContain('Access portal URL (optional)');
    expect(markup).toContain('AWS is creating the stack.');
    expect(markup).not.toContain('Role ARN');
  });

  it('hides the card without access or a saved configuration', () => {
    mockAccess.mockReturnValue(false);
    expect(renderToStaticMarkup(createElement(AwsComputeSettings))).toBe('');
  });
});
