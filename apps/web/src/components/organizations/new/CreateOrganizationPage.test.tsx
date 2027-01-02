import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import mockReact from 'react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as CreateOrganizationPageModule from './CreateOrganizationPage';

const mockTrialDays = 37;
const mockSeatPrice = 42;

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  TRIAL_DURATION_DAYS: mockTrialDays,
}));
jest.mock('@kilocode/web-shared/lib/organizations/constants', () => ({
  seatPrice: (plan: string, cycle: string) => {
    if (plan !== 'teams' || cycle !== 'annual') {
      throw new Error(`Unexpected seat price lookup: ${plan}/${cycle}`);
    }
    return mockSeatPrice;
  },
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useCreateOrganization: () => ({ mutateAsync: jest.fn() }),
}));
jest.mock('next/link', () => {
  return {
    __esModule: true,
    default: ({ children, href }: { children: ReactNode; href: string }) =>
      mockReact.createElement('a', { href }, children),
  };
});
jest.mock('motion/react', () => {
  return {
    AnimatePresence: ({ children }: { children?: ReactNode }) =>
      mockReact.createElement(mockReact.Fragment, null, children),
    motion: {
      div: ({ children }: { children?: ReactNode }) =>
        mockReact.createElement('div', null, children),
    },
  };
});

let CreateOrganizationPage: typeof CreateOrganizationPageModule.CreateOrganizationPage;

beforeAll(async () => {
  Object.assign(globalThis, { React: mockReact });
  ({ CreateOrganizationPage } = await import('./CreateOrganizationPage'));
});

describe('CreateOrganizationPage', () => {
  it('derives trial duration and Teams annual seat price from shared constants', () => {
    const html = renderToStaticMarkup(mockReact.createElement(CreateOrganizationPage));

    expect(html).toContain(`${mockTrialDays}-day free trial for Kilo Enterprise`);
    expect(html).toContain(`Start ${mockTrialDays}-day free trial for Kilo Enterprise`);
    expect(html).toContain(`$${mockSeatPrice} per user/month, billed annually`);
  });
});
