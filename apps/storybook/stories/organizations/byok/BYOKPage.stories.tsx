import { useState, type ReactNode } from 'react';
import { useQueryClient, type DataTag } from '@tanstack/react-query';
import type { Meta, StoryObj } from '@storybook/nextjs';
import { fn, screen, userEvent, within } from 'storybook/test';
import { useRouter, useSearchParams } from '@storybook/nextjs/navigation.mock';
import { useTRPC } from '@/lib/trpc/utils';
import { ConfirmProvider } from '@/components/ui/confirm';
import { RoleTestingProvider } from '@/contexts/RoleTestingContext';
import { PageTitleProvider, usePageTitle } from '@/contexts/PageTitleContext';
import { BYOKContent } from '@/components/organizations/BYOKContent';
import { PersonalBYOKPageClient } from '@/app/(app)/byok/PersonalBYOKPageClient';
import { mockOrganization } from '../../../src/mockData/organizations';

type Trpc = ReturnType<typeof useTRPC>;
type QueryData<Key> = Key extends DataTag<unknown, infer Data, unknown> ? Data : never;
type Outputs = {
  byok: {
    list: QueryData<ReturnType<Trpc['byok']['list']['queryKey']>>;
    listModelDetails: QueryData<ReturnType<Trpc['byok']['listModelDetails']['queryKey']>>;
  };
  models: { selectorList: QueryData<ReturnType<Trpc['models']['selectorList']['queryKey']>> };
  claudeBilling: { status: QueryData<ReturnType<Trpc['claudeBilling']['status']['queryKey']>> };
  organizations: {
    withMembers: QueryData<ReturnType<Trpc['organizations']['withMembers']['queryKey']>>;
  };
};

const ORGANIZATION_ID = '3f1b7a52-8c4e-4d0a-9a53-6e2d1c9b7f10';

const organization: Outputs['organizations']['withMembers'] = {
  ...mockOrganization,
  id: ORGANIZATION_ID,
  name: 'Example Corp',
};

const keys: Outputs['byok']['list'] = [
  {
    id: '6d2f0c1e-0b7a-4a55-8d0e-2f6c3a9b1e01',
    provider_id: 'anthropic',
    provider_name: 'Anthropic',
    management_source: 'user',
    is_enabled: true,
    serve_catalog_models: false,
    supports_catalog_mode: true,
    can_change_catalog_mode: true,
    created_at: '2026-10-02T09:15:00.000Z',
    updated_at: '2026-10-02T09:15:00.000Z',
    created_by: 'user-1',
    private_provider: null,
  },
  {
    id: '6d2f0c1e-0b7a-4a55-8d0e-2f6c3a9b1e02',
    provider_id: 'openai',
    provider_name: 'OpenAI',
    management_source: 'user',
    is_enabled: false,
    serve_catalog_models: false,
    supports_catalog_mode: true,
    can_change_catalog_mode: true,
    created_at: '2026-10-14T13:40:00.000Z',
    updated_at: '2026-11-03T08:05:00.000Z',
    created_by: 'user-1',
    private_provider: null,
  },
];

function testableModel(
  id: string,
  name: string,
  keyTest: 'default' | 'supported' = 'supported'
): Outputs['byok']['listModelDetails'][string][number] {
  return { id, name, costTracking: true, keyTest };
}

const supportedModels: Outputs['byok']['listModelDetails'] = {
  anthropic: [
    testableModel('anthropic/claude-sonnet-5.5', 'Claude Sonnet 5.5'),
    testableModel('anthropic/claude-haiku-5.5', 'Claude Haiku 5.5', 'default'),
  ],
  bedrock: [
    { id: 'amazon/nova-embed', name: 'Nova Embed, embeddings', costTracking: true },
    testableModel('amazon/nova-micro-v1', 'Amazon: Nova Micro 1.0', 'default'),
    testableModel('anthropic/claude-haiku-5.5', 'Anthropic: Claude Haiku 5.5'),
    testableModel('anthropic/claude-sonnet-5.5', 'Anthropic: Claude Sonnet 5.5'),
  ],
  openai: [
    testableModel('openai/gpt-6-luna', 'GPT-6 Luna', 'default'),
    testableModel('openai/gpt-6.1-terra', 'GPT-6.1 Terra'),
  ],
};

const prefixedModels: Outputs['byok']['listModelDetails'] = {
  ...supportedModels,
  'opencode-go': [
    testableModel('opencode-go/claude-haiku-5-5', 'Claude Haiku 5.5', 'default'),
    testableModel('opencode-go/deepseek-v4-pro', 'DeepSeek V4 Pro'),
    testableModel('opencode-go/glm-5.2', 'GLM-5.2'),
  ].map(model => ({ ...model, costTracking: false })),
};

const catalogModeModels: Outputs['byok']['listModelDetails'] = {
  'opencode-go': [
    testableModel('anthropic/claude-haiku-5.5', 'Claude Haiku 5.5', 'default'),
    testableModel('z-ai/glm-5.2', 'GLM-5.2'),
  ].map(model => ({ ...model, costTracking: false })),
};

function modelEntry(id: string, name: string): Outputs['models']['selectorList']['data'][number] {
  return {
    id,
    name,
    created: 1_760_000_000,
    description: name,
    architecture: {
      input_modalities: ['text'],
      output_modalities: ['text'],
      tokenizer: 'Other',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0.000003', completion: '0.000015' },
    context_length: 200_000,
    hasUserByokAvailable: true,
  };
}

const models: Outputs['models']['selectorList'] = {
  data: [
    modelEntry('anthropic/claude-sonnet-5.5', 'Anthropic: Claude Sonnet 5.5'),
    modelEntry('anthropic/claude-haiku-5.5', 'Anthropic: Claude Haiku 5.5'),
    modelEntry('openai/gpt-6.1-terra', 'OpenAI: GPT-6.1 Terra'),
  ],
};

const claudeStatus: Outputs['claudeBilling']['status'] = {
  state: 'not_connected',
  connectedAt: null,
  lastRefusalCode: null,
  providerId: 'claude-billing',
  providerName: 'Linked billing with Claude Platform',
  canManage: true,
  linkingAvailable: true,
  canSharePersonal: false,
  shareableLinks: [],
  sharedWith: [],
};

/**
 * Fills the React Query cache with every query the page issues on mount, before the first render,
 * so nothing fetches (Storybook has no tRPC server).
 */
function SeededQueries({
  organizationId,
  fallbackEnabled,
  children,
}: {
  organizationId?: string;
  fallbackEnabled: boolean;
  children: ReactNode;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  useState(() => {
    const scope = { organizationId };
    queryClient.setQueryData(trpc.byok.list.queryKey(organizationId ? scope : {}), keys);
    queryClient.setQueryData(
      trpc.byok.listModelDetails.queryKey({ catalogMode: false }),
      prefixedModels
    );
    queryClient.setQueryData(
      trpc.byok.listModelDetails.queryKey({ catalogMode: true }),
      catalogModeModels
    );
    queryClient.setQueryData(
      trpc.byok.listConnectionModels.queryKey({ connection: 'claude' }),
      supportedModels.anthropic.map(model => ({ ...model, costTracking: false }))
    );
    queryClient.setQueryData(trpc.byok.listConnectionModels.queryKey({ connection: 'chatgpt' }), [
      ...supportedModels.openai.map(model => ({ ...model, costTracking: false, available: true })),
      {
        id: 'openai/gpt-5.6-luna-pro',
        name: 'GPT-5.6 Luna Pro',
        costTracking: false,
        available: false,
      },
    ]);
    queryClient.setQueryData(
      trpc.byok.privateProvidersEnabled.queryKey(organizationId ? scope : {}),
      false
    );
    queryClient.setQueryData(trpc.byok.getKiloCreditsFallback.queryKey(scope), {
      enabled: fallbackEnabled,
    });
    queryClient.setQueryData(trpc.claudeBilling.status.queryKey(scope), claudeStatus);
    queryClient.setQueryData(
      trpc.models.selectorList.queryKey({ organizationId, audience: 'member' }),
      models
    );
    queryClient.setQueryData(trpc.models.preferred.queryKey(), ['anthropic/claude-sonnet-5.5']);
    if (organizationId) {
      queryClient.setQueryData(
        trpc.organizations.withMembers.queryKey({ organizationId }),
        organization
      );
    }
    return null;
  });
  return children;
}

/** The app shell renders the page title in its top bar, outside the page. */
function TopBarTitle() {
  const { title } = usePageTitle();
  return <h1 className="type-title px-6 pt-6">{title}</h1>;
}

function PageShell({ children }: { children: ReactNode }) {
  return (
    <PageTitleProvider>
      <RoleTestingProvider>
        <ConfirmProvider>
          <div className="bg-background min-h-screen">
            <TopBarTitle />
            {children}
          </div>
        </ConfirmProvider>
      </RoleTestingProvider>
    </PageTitleProvider>
  );
}

const meta: Meta = {
  title: 'Organizations/BYOK/Pages',
  parameters: {
    layout: 'fullscreen',
    nextjs: { appDirectory: false },
  },
  // The Claude billing card reads next/navigation, whose mocks are only installed with
  // appDirectory: true; that mode's AppRouterProvider fails to render here, so stub the hooks.
  beforeEach: () => {
    useSearchParams.mockReturnValue(new URLSearchParams() as ReturnType<typeof useSearchParams>);
    useRouter.mockReturnValue({
      push: fn(),
      replace: fn(),
      forward: fn(),
      back: fn(),
      prefetch: fn(),
      refresh: fn(),
    });
  },
};

export default meta;
type Story = StoryObj<typeof meta>;

export const OrganizationOwner: Story = {
  render: () => (
    <PageShell>
      <SeededQueries organizationId={ORGANIZATION_ID} fallbackEnabled={false}>
        <div className="container m-auto max-w-[1140px] p-4 md:p-6">
          <BYOKContent organizationId={ORGANIZATION_ID} role="owner" />
        </div>
      </SeededQueries>
    </PageShell>
  ),
};

export const Personal: Story = {
  render: () => (
    <PageShell>
      <SeededQueries fallbackEnabled>
        <PersonalBYOKPageClient />
      </SeededQueries>
    </PageShell>
  ),
};

async function openAddKeyDialog(canvasElement: HTMLElement, provider = 'OpenCode Go') {
  const page = within(canvasElement.ownerDocument.body);
  await userEvent.click(await page.findByRole('button', { name: 'Add Key' }));
  await userEvent.click(await page.findByRole('combobox', { name: 'Provider' }));
  await userEvent.click(await page.findByRole('option', { name: provider }));
  return page;
}

export const AddKeyCatalogModelIds: Story = {
  ...OrganizationOwner,
  play: async ({ canvasElement }) => {
    await openAddKeyDialog(canvasElement);
  },
};

export const AddKeyProviderModelIds: Story = {
  ...OrganizationOwner,
  play: async ({ canvasElement }) => {
    const page = await openAddKeyDialog(canvasElement);
    await userEvent.click(await page.findByRole('switch', { name: 'Use Kilo catalog model IDs' }));
  },
};

export const AddKeyTestModel: Story = {
  ...OrganizationOwner,
  play: async ({ canvasElement }) => {
    const page = await openAddKeyDialog(canvasElement, 'AWS Bedrock');
    await userEvent.click(await page.findByRole('combobox', { name: /^Test model/ }));
  },
};

export const AddKeyWithoutModels: Story = {
  ...OrganizationOwner,
  play: async ({ canvasElement }) => {
    await openAddKeyDialog(canvasElement, 'Cohere');
  },
};

export const TestStoredKey: Story = {
  ...OrganizationOwner,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(await page.findByRole('button', { name: 'Test Anthropic API key' }));
    await screen.findByRole('dialog');
  },
};
