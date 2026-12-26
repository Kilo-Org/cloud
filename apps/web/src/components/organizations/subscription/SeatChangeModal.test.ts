import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  useInvalidateAllOrganizationData,
  useOrganizationSeatUsage,
  useUpdateOrganizationSeatCount,
} from '@/app/api/organizations/hooks';
import { usePaidCreditPolicyReady } from '@/components/payment/CreditExpiryNotice';
import { SeatChangeModal } from './SeatChangeModal';

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationSeatUsage: jest.fn(),
  useUpdateOrganizationSeatCount: jest.fn(),
  useInvalidateAllOrganizationData: jest.fn(),
}));
jest.mock('@/components/payment/CreditExpiryNotice', () => ({
  CreditExpiryNotice: () => null,
  usePaidCreditPolicyReady: jest.fn(),
}));
jest.mock('@/components/organizations/LockableContainer', () => ({
  LockableContainer: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  DialogContent: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  DialogDescription: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  DialogFooter: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  DialogHeader: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  DialogTitle: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

Object.assign(globalThis, { React });

const mockedUseOrganizationSeatUsage = jest.mocked(useOrganizationSeatUsage);
const mockedUseUpdateOrganizationSeatCount = jest.mocked(useUpdateOrganizationSeatCount);
const mockedUseInvalidateAllOrganizationData = jest.mocked(useInvalidateAllOrganizationData);
const mockedUsePaidCreditPolicyReady = jest.mocked(usePaidCreditPolicyReady);

function renderModal(isOpen: boolean) {
  return renderToStaticMarkup(
    React.createElement(SeatChangeModal, {
      isOpen,
      onClose: jest.fn(),
      currentSeatCount: 3,
      organizationId: 'org_123',
      price: 20,
    })
  );
}

describe('SeatChangeModal query gating', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedUseUpdateOrganizationSeatCount.mockReturnValue({
      isPending: false,
      mutateAsync: jest.fn(),
    } as never);
    mockedUseInvalidateAllOrganizationData.mockReturnValue(jest.fn() as never);
    mockedUseOrganizationSeatUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
    } as never);
    mockedUsePaidCreditPolicyReady.mockReturnValue(false);
  });

  it('disables seat usage and credit policy queries while closed', () => {
    renderModal(false);
    expect(mockedUseOrganizationSeatUsage).toHaveBeenCalledWith('org_123', { enabled: false });
    expect(mockedUsePaidCreditPolicyReady).toHaveBeenCalledWith({ enabled: false });
  });

  it('enables seat usage and credit policy queries when open', () => {
    renderModal(true);
    expect(mockedUseOrganizationSeatUsage).toHaveBeenCalledWith('org_123', { enabled: true });
    expect(mockedUsePaidCreditPolicyReady).toHaveBeenCalledWith({ enabled: true });
  });

  it('associates the new seat count label and names the stepper buttons', () => {
    const markup = renderModal(true);

    const labelMatch = markup.match(/<label[^>]*for="([^"]+)"[^>]*>New Seat Count<\/label>/);
    expect(labelMatch).not.toBeNull();
    const inputMatch = markup.match(/<input[^>]*id="([^"]+)"/);
    expect(inputMatch).not.toBeNull();
    expect(inputMatch?.[1]).toBe(labelMatch?.[1]);

    expect(markup).toContain('aria-label="Decrease seat count"');
    expect(markup).toContain('aria-label="Increase seat count"');
    expect(markup).toMatch(
      /<button[^>]*aria-label="Decrease seat count"[^>]*>[\s\S]*?<svg[^>]*aria-hidden="true"/
    );
    expect(markup).toMatch(
      /<button[^>]*aria-label="Increase seat count"[^>]*>[\s\S]*?<svg[^>]*aria-hidden="true"/
    );
  });
});
