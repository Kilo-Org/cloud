import { type Href } from 'expo-router';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';

import { ProfileMcpScreen } from '@/components/profiles/profile-mcp-screen';
import {
  changeText,
  confirmRequest,
  findAll,
  findField,
  findOne,
  pressEmptyAction,
  pressPressable,
  pressSheetCancel,
  pressSheetDone,
  type TestConfirmMock,
} from '@/test/mounted-tree.test-helpers';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

export {
  changeText,
  confirmRequest,
  findAll,
  findField,
  findOne,
  pressEmptyAction,
  pressPressable,
  pressSheetCancel,
  pressSheetDone,
  type TestConfirmMock,
};

/** The default destination the Profile tab's routes pass: their own Profiles list. */
const PROFILES_LIST_HREF = '/(app)/(tabs)/(3_profile)/profiles' as Href;

/**
 * Shared harness for the Profile MCP mounted tests. The `vi.mock` calls stay in
 * the test file (they must be hoisted there); everything that does not depend
 * on the hoisted mock state lives here.
 */

export type TestMcpServer = {
  id: string;
  name: string;
  type: 'local' | 'remote';
  enabled: boolean;
  timeout: number | null;
  config: {
    command?: string[];
    url?: string;
    environment?: Record<string, string>;
    headers?: Record<string, string>;
  };
};

export function testProfile(mcpServers: TestMcpServer[] = []) {
  return mcpServers;
}

export function testServer(overrides: Partial<TestMcpServer> = {}): TestMcpServer {
  return {
    id: 'mcp-1',
    name: 'docs',
    type: 'local',
    enabled: true,
    timeout: null,
    config: {
      command: ['npx', '@example/mcp'],
      environment: { API_KEY: '\u2022\u2022\u2022\u2022' },
    },
    ...overrides,
  };
}

/**
 * Press a row's content press by the action it opens: the name starts with the
 * action and continues with the facts the row paints under the server name
 * (its type, key count and command or URL), which one element cannot split.
 */
export function pressRowContentPress(root: ReactTestInstance, action: string): void {
  const pressable = findAll(root, 'Pressable').find(node => {
    const label: unknown = node.props.accessibilityLabel;
    return typeof label === 'string' && (label === action || label.startsWith(`${action}, `));
  });
  if (!pressable) {
    throw new Error(`row content press ${action} was not rendered`);
  }
  const onPress: unknown = pressable.props.onPress;
  if (typeof onPress !== 'function') {
    throw new TypeError(`row content press ${action} has no handler`);
  }
  // Checked to be a function above; the stub props carry no call signature.
  const press = onPress as () => void;
  act(() => {
    press();
  });
}

/** Press the list's Add MCP server button, the only one a populated list renders. */
export function pressAddButton(renderer: ReactTestRenderer): void {
  const onPress: unknown = findOne(renderer.root, 'Button').props.onPress;
  if (typeof onPress !== 'function') {
    throw new TypeError('the add button has no press handler');
  }
  // Checked to be a function above; the stub props carry no call signature.
  const press = onPress as () => void;
  act(() => {
    press();
  });
}

// eslint-disable-next-line typescript-eslint/promise-function-async -- returning the harness promise unchanged
export function mountScreen(organizationId?: string) {
  return renderWithProviders(
    createElement(ProfileMcpScreen, {
      profileId: 'profile-1',
      organizationId,
      backFallback: PROFILES_LIST_HREF,
    })
  );
}

/** Re-render the mounted screen against fresh mock data, keeping the providers. */
export function rerenderScreen(
  renderer: ReactTestRenderer,
  queryClient: QueryClient,
  organizationId?: string
): void {
  renderer.update(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ProfileMcpScreen, {
        profileId: 'profile-1',
        organizationId,
        backFallback: PROFILES_LIST_HREF,
      })
    )
  );
}
