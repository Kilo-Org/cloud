import { type Href } from 'expo-router';
import { createElement } from 'react';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { ProfileVariablesScreen } from '@/components/profiles/profile-variables-screen';
import {
  changeText,
  confirmRequest,
  findAll,
  findField,
  findOne,
  findPressable,
  pressPressable,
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
  findPressable,
  pressPressable,
  type TestConfirmMock,
};

/** The default destination the Profile tab's routes pass: their own Profiles list. */
const PROFILES_LIST_HREF = '/(app)/(tabs)/(3_profile)/profiles' as Href;

/**
 * Shared harness for the Profile Variables mounted tests. The `vi.mock` calls
 * stay in the test file (they must be hoisted there); everything that does not
 * depend on the hoisted mock state lives here.
 */

type TestVar = {
  key: string;
  value: string;
  isSecret: boolean;
  delivery?: 'env' | 'network';
  allowedHosts?: readonly string[] | null;
  locations?: readonly string[] | null;
};

/** The variable list the mocked `useAgentProfileVars` returns. */
export type TestVars = TestVar[];

export function testVars(vars: TestVar[] = []): TestVars {
  return vars;
}

function findButton(root: ReactTestInstance, label: string): ReactTestInstance {
  const button = [...findAll(root, 'Button'), ...findAll(root, 'StateAction')].find(
    node =>
      node.props.label === label || node.findAll(child => child.props.children === label).length > 0
  );
  if (!button) {
    throw new Error(`button ${label} was not rendered`);
  }
  return button;
}

export function pressButton(root: ReactTestInstance, label: string): void {
  const button = findButton(root, label);
  act(() => {
    (button.props as { onPress: () => void }).onPress();
  });
}

type TestSwitchProps = { value: boolean; onValueChange: (value: boolean) => void };

/** The form's secret toggle; the mocked `react-native` renders it as a node. */
function findSwitch(root: ReactTestInstance): ReactTestInstance {
  const node = findAll(root, 'Switch')[0];
  if (!node) {
    throw new Error('the form rendered no Switch');
  }
  return node;
}

export function isSecretToggleOn(root: ReactTestInstance): boolean {
  const props: Record<string, unknown> = findSwitch(root).props;
  return props.value === true;
}

export function toggleSecret(root: ReactTestInstance, value: boolean): void {
  const props: Record<string, unknown> = findSwitch(root).props;
  const onValueChange = props.onValueChange;
  if (typeof onValueChange !== 'function') {
    throw new TypeError('the secret toggle rendered no onValueChange');
  }
  // The renderer's props are untyped records; the node above is the Switch itself.
  const handler = onValueChange as TestSwitchProps['onValueChange'];
  act(() => {
    handler(value);
  });
}

// eslint-disable-next-line typescript-eslint/promise-function-async -- returning the harness promise unchanged
export function mountScreen(organizationId?: string) {
  return renderWithProviders(
    createElement(ProfileVariablesScreen, {
      profileId: 'profile-1',
      organizationId,
      backFallback: PROFILES_LIST_HREF,
    })
  );
}

export function rerenderScreen(
  renderer: ReactTestRenderer,
  queryClient: QueryClient,
  organizationId?: string
): void {
  renderer.update(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ProfileVariablesScreen, {
        profileId: 'profile-1',
        organizationId,
        backFallback: PROFILES_LIST_HREF,
      })
    )
  );
}
