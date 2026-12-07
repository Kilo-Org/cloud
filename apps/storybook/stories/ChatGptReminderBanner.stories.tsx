import type { Meta, StoryObj } from '@storybook/nextjs';
import { ChatGptReminderBannerView } from '@/components/chatgpt/ChatGptReminderBanner';

const meta: Meta<typeof ChatGptReminderBannerView> = {
  title: 'Components/Feedback/ChatGptReminderBanner',
  component: ChatGptReminderBannerView,
  args: { onDismiss: () => {} },
};

export default meta;
type Story = StoryObj<typeof meta>;

export const ApiKey: Story = { args: { reminder: 'api_key' } };
export const SubscriptionDisconnected: Story = { args: { reminder: 'subscription_disconnected' } };
export const Reconnect: Story = { args: { reminder: 'reconnect' } };
