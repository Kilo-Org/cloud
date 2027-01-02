import { CLOUDFLARE_CONTAINERS_INSTANCES } from '@kilocode/worker-utils/sandbox-allocation';
import { useComputeRatePresentation } from './useComputeRatePresentation';
import { useComputePrice } from './useComputePrice';

let mockStatus:
  | {
      policy?: 'charged' | 'shadow' | 'exempt';
      admitted?: boolean;
      billingMode?: 'paid' | 'shadow';
    }
  | undefined;
const mockUseComputePolicy = jest.fn((_instance: unknown, _organizationId?: string) => mockStatus);
jest.mock('./useComputePolicy', () => ({
  useComputePolicy: (instance: unknown, organizationId?: string) =>
    mockUseComputePolicy(instance, organizationId),
}));
let mockRates: { instance: string; hourlyUsd: number | null; available: boolean }[] | undefined;
const mockQueryOptions = jest.fn(() => ({}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: mockRates }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({ computeBilling: { rates: { queryOptions: mockQueryOptions } } }),
}));

const destination = {
  provider: { id: 'cloudflare-containers', account: 'kilo' },
  instanceType: 'standard-3',
} as const;

describe('useComputePrice', () => {
  beforeEach(() => {
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: true }];
    mockStatus = { policy: 'charged', admitted: true, billingMode: 'paid' };
    mockUseComputePolicy.mockClear();
    mockQueryOptions.mockClear();
  });

  it('distinguishes an unavailable price from an unavailable sandbox', () => {
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: false }];
    expect(useComputePrice()(destination)).toBe('Price unavailable');
  });

  it('labels missing SKU pricing consistently', () => {
    mockRates = [{ instance: 'standard-3', hourlyUsd: null, available: false }];
    expect(useComputePrice()(destination)).toBe('Price unavailable');
  });

  it('formats an available hourly rate', () => {
    expect(useComputePrice()(destination)).toBe('~$0.18/hr');
  });

  it('labels omitted-policy shadow-mode rates as an upcoming price', () => {
    mockStatus = { billingMode: 'shadow' };
    expect(useComputePrice()(destination)).toBe('Upcoming compute price: ~$0.18/hr');
  });

  it('labels a shadow rollout policy without a rate charge', () => {
    mockStatus = { policy: 'shadow', admitted: true, billingMode: 'shadow' };
    expect(useComputePrice()(destination)).toBe('No charge (rollout)');
  });

  it('keeps policy labels while rates are loading', () => {
    mockStatus = { policy: 'exempt', admitted: true, billingMode: 'paid' };
    mockRates = undefined;
    expect(useComputePrice()(destination)).toBe('Included');
  });

  it('keeps policy labels ahead of rate pricing', () => {
    mockStatus = { policy: 'exempt', admitted: true, billingMode: 'paid' };
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: false }];
    expect(useComputePrice()(destination)).toBe('Included');
  });

  it('omits the price while rates are loading', () => {
    mockRates = undefined;
    expect(useComputePrice()(destination)).toBeUndefined();
  });

  it('omits the price while the policy status is loading', () => {
    mockStatus = undefined;
    expect(useComputePrice()(destination)).toBeUndefined();
  });

  it('omits the price for providers that bill compute themselves', () => {
    expect(
      useComputePrice()({ provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' })
    ).toBeUndefined();
  });

  it('uses the default staleTime and enables compute queries by default', () => {
    expect(useComputeRatePresentation('org-1')(destination)).toEqual({
      kind: 'price',
      billingMode: 'paid',
      label: 'Compute price',
      price: '~$0.18/hr',
    });
    expect(mockQueryOptions).toHaveBeenCalledWith(undefined, {
      enabled: true,
      staleTime: 300_000,
    });
    expect(mockUseComputePolicy).toHaveBeenCalledWith(CLOUDFLARE_CONTAINERS_INSTANCES[0], 'org-1');
  });

  it('disables compute queries and omits prices when disabled', () => {
    const priceOf = useComputePrice('org-1', false);
    expect(mockQueryOptions).toHaveBeenCalledWith(undefined, {
      enabled: false,
      staleTime: 300_000,
    });
    expect(mockUseComputePolicy).toHaveBeenCalledWith(null, 'org-1');
    expect(priceOf(destination)).toBeUndefined();
  });
});
