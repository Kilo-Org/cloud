import type { Meta, StoryObj } from '@storybook/nextjs';
import { FreeTrialWarningBanner } from '@/components/organizations/FreeTrialWarningBanner';

const meta = {
  title: 'Organizations/Trial Nudges/Banner',
  component: FreeTrialWarningBanner,
  args: {
    plan: 'enterprise',
    trialEndsAt: '2026-06-22T12:00:00.000Z',
    contactBilling: "Contact your organization's billing owner to subscribe.",
  },
  parameters: {
    layout: 'padded',
  },
} satisfies Meta<typeof FreeTrialWarningBanner>;

export default meta;
type Story = StoryObj<typeof meta>;

// Owner-specific examples for specific states
export const Owner_ActiveEarly: Story = {
  args: {
    trialStatus: 'trial_active',
    daysRemaining: 25,
    onUpgradeClick: () => console.log('Upgrade clicked'),
  },
};

export const Owner_EndingSoon: Story = {
  args: {
    trialStatus: 'trial_ending_soon',
    daysRemaining: 7,
    onUpgradeClick: () => console.log('Upgrade clicked'),
  },
};

export const Owner_ExpiresToday: Story = {
  args: {
    trialStatus: 'trial_expires_today',
    daysRemaining: 0,
    onUpgradeClick: () => console.log('Upgrade clicked'),
  },
};

// Member-specific examples for specific states
export const Member_ActiveEarly: Story = {
  args: {
    trialStatus: 'trial_active',
    daysRemaining: 25,
  },
};

export const Member_EndingSoon: Story = {
  args: {
    trialStatus: 'trial_ending_soon',
    daysRemaining: 7,
  },
};

export const Member_ExpiresToday: Story = {
  args: {
    trialStatus: 'trial_expires_today',
    daysRemaining: 0,
  },
};
