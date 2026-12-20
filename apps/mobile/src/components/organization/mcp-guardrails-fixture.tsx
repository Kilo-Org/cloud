import { type MobileRouter } from '@kilocode/trpc/mobile';
import { MutationCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  type McpConnectionClientFilter,
  type McpConnectionDecisionFilter,
  McpConnectionFilters,
  McpConnectionRow,
  McpConnectionsEmptyState,
} from '@/components/organization/mcp-connections-screen';
import { McpSkillGuardrailsSection } from '@/components/organization/mcp-skill-guardrails-section';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { type McpConnection, type OrgMcpGuardrails } from '@/lib/organization/mcp-guardrails';
import { TRPCProvider } from '@/lib/trpc';

// In a development build, open dev/mcp-guardrails-fixture/<state> through the
// app's native link scheme, where <state> is `guardrails`, `connections`,
// `connections-empty` or `connections-error`. The app's selected language
// applies. The routes live under (auth) because the parity emulator runs signed
// out; the guardrails state answers the MCP guardrails read across the usual
// tRPC boundary with fixed data, and the connection states render the screen's
// own rows, filters and states over fixed connections. Writes are refused by
// the fixture's mutation cache before any mutation runs.

type McpGuardrailsFixtureState =
  | 'guardrails'
  | 'connections'
  | 'connections-empty'
  | 'connections-error';

const FIXTURE_STATES: readonly McpGuardrailsFixtureState[] = [
  'guardrails',
  'connections',
  'connections-empty',
  'connections-error',
];

/** The fixture state a `?state=` value names; anything else opens the guardrails section. */
export function mcpGuardrailsFixtureState(value: string | undefined): McpGuardrailsFixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'guardrails';
}

const FIXTURE_GUARDRAILS: OrgMcpGuardrails = {
  enforcement: {
    mcp: 'enforce',
    skill: { enabled: true, scanBeforeUse: true },
  },
  guardrails: [
    {
      id: 'guardrail-remote',
      type: 'mcp',
      identityKey: 'remote:https://mcp.example.com/sse',
      name: 'Example Remote MCP',
      description: 'Design system tools for the team.',
      status: 'enabled',
      source: { registry: 'custom', id: null },
      config: { kind: 'remote', url: 'https://mcp.example.com/sse' },
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:00:00.000Z',
    },
    {
      id: 'guardrail-github',
      type: 'mcp',
      identityKey: 'npm:@modelcontextprotocol/server-github',
      name: 'GitHub MCP',
      description: 'Repository and issue tools.',
      status: 'enabled',
      source: { registry: 'kilo_marketplace', id: 'kilo-github' },
      config: {
        kind: 'package',
        ecosystem: 'npm',
        identifier: '@modelcontextprotocol/server-github',
        version_spec: '^1.0.0',
        min_version: '1.0.0',
      },
      createdAt: '2026-12-02T09:00:00.000Z',
      updatedAt: '2026-12-02T09:00:00.000Z',
    },
    {
      id: 'guardrail-notion',
      type: 'mcp',
      identityKey: 'pypi:notion-mcp-server',
      name: 'Notion MCP',
      description: null,
      status: 'disabled',
      source: { registry: 'mcp_registry', id: 'io.example.notion' },
      config: {
        kind: 'package',
        ecosystem: 'pypi',
        identifier: 'notion-mcp-server',
        version_spec: null,
        min_version: null,
      },
      createdAt: '2026-12-03T09:00:00.000Z',
      updatedAt: '2026-12-03T09:00:00.000Z',
    },
  ],
};

const FIXTURE_CONNECTIONS: readonly McpConnection[] = [
  {
    identityKey: 'remote:https://mcp.example.com/sse',
    target: { kind: 'remote', url: 'https://mcp.example.com/sse' },
    serverName: 'Example Remote MCP',
    clients: ['cli', 'vscode'],
    allowedUsers: 3,
    deniedUsers: 0,
    lastSeenAt: '2026-12-18T14:30:00.000Z',
    isOnAllowedList: true,
  },
  {
    identityKey: 'npm:@acme/mcp-toolkit',
    target: { kind: 'package', ecosystem: 'npm', identifier: '@acme/mcp-toolkit' },
    serverName: 'Acme Toolkit',
    clients: ['cloud_agent', 'jetbrains'],
    allowedUsers: 0,
    deniedUsers: 2,
    lastSeenAt: '2026-12-19T09:05:00.000Z',
    isOnAllowedList: false,
  },
  {
    identityKey: 'pypi:notion-mcp-server',
    target: { kind: 'package', ecosystem: 'pypi', identifier: 'notion-mcp-server' },
    serverName: null,
    clients: ['other'],
    allowedUsers: 1,
    deniedUsers: 1,
    lastSeenAt: '2026-12-17T22:15:00.000Z',
    isOnAllowedList: true,
  },
];

function fixtureResponse(data: OrgMcpGuardrails): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createFixtureClient() {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://mcp-guardrails-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error('MCP guardrails fixture does not allow writes');
          }
          if (url.includes('/organizations.mcpGuardrails.list')) {
            return fixtureResponse(FIXTURE_GUARDRAILS);
          }
          throw new Error('Read not provided by the MCP guardrails fixture');
        },
      }),
    ],
  });
}

function GuardrailsFixtureBody() {
  const { t } = useTranslation();
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
        mutationCache: new MutationCache({
          onMutate: () => {
            throw new Error('MCP guardrails fixture does not allow writes');
          },
        }),
      })
  );
  const [client] = useState(() => createFixtureClient());
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={client} queryClient={queryClient}>
        <View className="flex-1 bg-background">
          <ScreenHeader title={t('organizationGuardrails.title')} />
          <TabScreenScrollView
            className="flex-1"
            contentContainerClassName={SCREEN_BODY_CLASS}
            showsVerticalScrollIndicator={false}
          >
            <McpSkillGuardrailsSection organizationId="fixture-org" />
          </TabScreenScrollView>
        </View>
      </TRPCProvider>
    </QueryClientProvider>
  );
}

function ConnectionsFixtureBody({
  state,
}: Readonly<{ state: Exclude<McpGuardrailsFixtureState, 'guardrails'> }>) {
  const { t } = useTranslation();
  const [decision, setDecision] = useState<McpConnectionDecisionFilter>('all');
  const [client, setClient] = useState<McpConnectionClientFilter>('all');
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organizationGuardrails.mcpConnections.title')} />
      {state === 'connections-error' ? (
        <QueryError
          className="bg-background"
          message={t('organizationGuardrails.mcpConnections.loadError')}
          onRetry={() => undefined}
        />
      ) : (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          <Text variant="muted">{t('organizationGuardrails.mcpConnections.intro')}</Text>
          <McpConnectionFilters
            decision={decision}
            client={client}
            onDecisionChange={setDecision}
            onClientChange={setClient}
          />
          {state === 'connections-empty' ? (
            <McpConnectionsEmptyState filtered={false} />
          ) : (
            <Section label={t('organizationGuardrails.mcpConnections.listTitle')}>
              <RowGroup>
                {FIXTURE_CONNECTIONS.map(connection => (
                  <McpConnectionRow
                    key={connection.identityKey}
                    connection={connection}
                    approving={false}
                    onOpenUsers={() => undefined}
                    onApprove={() => undefined}
                  />
                ))}
              </RowGroup>
            </Section>
          )}
        </TabScreenScrollView>
      )}
    </View>
  );
}

export function McpGuardrailsFixture({ state }: Readonly<{ state: McpGuardrailsFixtureState }>) {
  return state === 'guardrails' ? (
    <GuardrailsFixtureBody />
  ) : (
    <ConnectionsFixtureBody state={state} />
  );
}
