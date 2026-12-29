import { type Href } from 'expo-router';
import { createElement } from 'react';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { ProfileSkillsScreen } from '@/components/profiles/profile-skills-screen';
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
 * Shared harness for the Profile Skills mounted tests. The `vi.mock` calls
 * stay in the test file (they must be hoisted there); everything that does not
 * depend on the hoisted mock state lives here.
 */

export type TestSkill = {
  id: string;
  name: string;
  sourceType: string;
  enabled: boolean;
  rawMarkdown: string;
};

/** The skill list the mocked `useAgentProfileSkills` returns. */
export type TestSkills = TestSkill[];

export function testSkills(skills: TestSkill[] = []): TestSkills {
  return skills;
}

export function testSkill(overrides: Partial<TestSkill> = {}): TestSkill {
  return {
    id: 'skill-1',
    name: 'code-review',
    sourceType: 'custom',
    enabled: true,
    rawMarkdown: 'Body',
    ...overrides,
  };
}

/** Press the add CTA a loaded, non-empty list renders as its last row. */
export function pressAddButton(root: ReactTestInstance): void {
  const button = findOne(root, 'Button');
  act(() => {
    (button.props as { onPress: () => void }).onPress();
  });
}

/** Press the Import .zip control, which sits after Add skill on a loaded list. */
export function pressImportButton(root: ReactTestInstance): void {
  const button = findAll(root, 'Button').at(-1);
  if (!button) {
    throw new Error('no import button rendered');
  }
  act(() => {
    (button.props as { onPress: () => void }).onPress();
  });
}

// eslint-disable-next-line typescript-eslint/promise-function-async -- returning the harness promise unchanged
export function mountScreen(organizationId?: string) {
  return renderWithProviders(
    createElement(ProfileSkillsScreen, {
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
      createElement(ProfileSkillsScreen, {
        profileId: 'profile-1',
        organizationId,
        backFallback: PROFILES_LIST_HREF,
      })
    )
  );
}
