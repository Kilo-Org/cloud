import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs';
import {
  ByokKiloCreditsFallbackCardView,
  type ByokKiloCreditsFallbackCardViewProps,
} from '@/components/organizations/byok/ByokKiloCreditsFallbackCard';

function InteractiveCard(props: ByokKiloCreditsFallbackCardViewProps) {
  const [enabled, setEnabled] = useState(props.enabled);
  return <ByokKiloCreditsFallbackCardView {...props} enabled={enabled} onChange={setEnabled} />;
}

const meta: Meta<typeof ByokKiloCreditsFallbackCardView> = {
  title: 'Organizations/BYOK/ByokKiloCreditsFallbackCard',
  component: ByokKiloCreditsFallbackCardView,
  parameters: {
    layout: 'padded',
    nextjs: { appDirectory: false },
  },
  decorators: [
    Story => (
      <div className="bg-background max-w-3xl p-4">
        <Story />
      </div>
    ),
  ],
  render: args => <InteractiveCard {...args} />,
};

export default meta;
type Story = StoryObj<typeof ByokKiloCreditsFallbackCardView>;

export const PersonalOn: Story = {
  args: { enabled: true, canEdit: true, isOrganization: false },
};

export const PersonalOff: Story = {
  args: { enabled: false, canEdit: true, isOrganization: false },
};

export const OrganizationOn: Story = {
  args: { enabled: true, canEdit: true, isOrganization: true },
};

export const OrganizationOff: Story = {
  args: { enabled: false, canEdit: true, isOrganization: true },
};

export const OrganizationReadOnly: Story = {
  args: { enabled: false, canEdit: false, isOrganization: true },
};
